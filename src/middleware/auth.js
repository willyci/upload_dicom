import crypto from 'crypto';

/**
 * Two roles, told apart by a password.
 *
 * The password guards the *routes*, not the pages. Which page a visitor is looking at is a fact
 * about their browser and nothing more - anyone can call the delete route directly with curl, having
 * never loaded either page - so a hidden button or an /admin URL decides appearances while this
 * decides what the server will actually do.
 */
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'nimda';

/**
 * Signs the role cookie. Generated per boot unless one is configured, which simply means a restart
 * asks admins to sign in again - cheap, and far better than a hardcoded fallback secret that would
 * let anyone who reads this file mint their own admin cookie.
 */
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const COOKIE_NAME = 'med2xr_role';
const SESSION_HOURS = 12;

/** Compares without leaking the answer in the timing. */
function passwordMatches(candidate) {
    const expected = Buffer.from(ADMIN_PASSWORD);
    const given = Buffer.from(String(candidate ?? ''));

    // timingSafeEqual throws on a length mismatch, which would itself be a timing signal, so the
    // lengths are equalised first and the real comparison decides the outcome.
    const padded = Buffer.alloc(expected.length);
    given.copy(padded);

    return crypto.timingSafeEqual(expected, padded) && given.length === expected.length;
}

function sign(value) {
    return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}

/** role|expiry|signature - unreadable to tamper with, since the signature covers both fields. */
function mintCookie(role) {
    const expires = Date.now() + SESSION_HOURS * 3600000;
    const payload = `${role}|${expires}`;
    return `${payload}|${sign(payload)}`;
}

function readCookie(header, name) {
    if (!header) return null;

    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
    }

    return null;
}

/**
 * The role this request carries: 'admin' only with a valid, unexpired signature.
 *
 * Everything else - no cookie, a forged one, an expired one - is an anonymous user, which is the
 * safe direction to fail in: the worst outcome is an admin being asked to sign in again.
 */
export function roleOf(req) {
    const cookie = readCookie(req.headers.cookie, COOKIE_NAME);
    if (!cookie) return 'user';

    const [role, expires, signature] = cookie.split('|');
    if (!role || !expires || !signature) return 'user';

    const payload = `${role}|${expires}`;
    const expected = sign(payload);

    if (signature.length !== expected.length) return 'user';
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return 'user';
    if (Number(expires) < Date.now()) return 'user';

    return role === 'admin' ? 'admin' : 'user';
}

export function isAdmin(req) {
    return roleOf(req) === 'admin';
}

/**
 * Challenges with HTTP Basic, which the browser answers with its own password dialog - no login
 * page to build, and nothing for the page's own JavaScript to hold or leak.
 */
export function requireAdminPassword(req, res, next) {
    if (isAdmin(req)) return next();

    const header = req.headers.authorization || '';
    const [scheme, encoded] = header.split(' ');

    if (scheme === 'Basic' && encoded) {
        // Any username; the password is the credential. Said plainly because a username that is
        // checked somewhere and ignored here would be a confusing half-measure.
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        const password = decoded.slice(decoded.indexOf(':') + 1);

        if (passwordMatches(password)) {
            // Secure only where the connection actually is: set unconditionally it would be dropped
            // by the browser over plain HTTP and local development could never sign in.
            const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
            res.setHeader('Set-Cookie',
                `${COOKIE_NAME}=${mintCookie('admin')}; Path=/; HttpOnly; SameSite=Lax; ` +
                `Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`);
            return next();
        }

        console.warn(`[auth] failed admin password from ${req.ip}`);
    }

    res.setHeader('WWW-Authenticate', 'Basic realm="Med2XR admin", charset="UTF-8"');
    res.status(401).send('Admin password required.');
}

/**
 * An anonymous visitor's identity, so they can delete what they uploaded and nothing else.
 *
 * A random bearer token in a cookie, not a name: there are no accounts here, and the only question
 * the delete route has to answer is "did this browser upload this dataset". Minted on first upload
 * and good for longer than an anonymous dataset lives, so it cannot expire out from under one.
 */
const UPLOADER_COOKIE = 'med2xr_uploader';
const UPLOADER_DAYS = 7;

export function uploaderToken(req) {
    return readCookie(req.headers.cookie, UPLOADER_COOKIE);
}

/**
 * Stored as a hash, never as the token.
 *
 * owner.json lives inside the dataset folder, which is served as static files - so the token itself
 * would be downloadable by anyone, who could then present it and delete that dataset. The hash
 * proves a match without being useful to whoever reads it.
 */
export function hashToken(token) {
    return token ? crypto.createHash('sha256').update(token).digest('hex') : null;
}

/** Gives the browser a token if it has none, and returns whichever it now holds. */
export function ensureUploaderToken(req, res) {
    const existing = uploaderToken(req);
    if (existing) return existing;

    const token = crypto.randomBytes(32).toString('hex');
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';

    // Appended rather than assigned: the admin sign-in may have set a cookie on this same response.
    const existingHeader = res.getHeader('Set-Cookie');
    const cookie = `${UPLOADER_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; ` +
        `Max-Age=${UPLOADER_DAYS * 86400}${secure ? '; Secure' : ''}`;

    res.setHeader('Set-Cookie', existingHeader ? [].concat(existingHeader, cookie) : cookie);
    return token;
}

/** Ends an admin session. The uploader token is left alone - it is not a sign-in. */
export function clearAdminSession(res) {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

/** Refuses the request unless it carries an admin session. For routes, not for pages. */
export function requireAdmin(req, res, next) {
    if (isAdmin(req)) return next();

    res.status(403).json({
        success: false,
        message: 'This dataset belongs to the admin. Sign in at /admin to delete it.',
    });
}
