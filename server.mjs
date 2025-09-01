import fs from 'fs';
import path from 'path';
import Fastify from 'fastify';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

// --- Paths & Setup ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const SSL_DIR = path.resolve(__dirname, 'ssl');
const KEY_PATH = path.join(SSL_DIR, 'origin.key');
const CERT_PATH = path.join(SSL_DIR, 'origin.crt');

const IMAGES_DIR = path.resolve(__dirname, 'images');
const LOG_DIR = path.resolve(__dirname, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const ACCESS_LOG = path.join(LOG_DIR, 'access.log');

// Whitelist (Host header/X-Forwarded-Host için)
const ALLOWED_HOSTS = new Set([
    '127.0.0.1',
    'localhost',
    'subdomain.domain.com',
    'www.domain.com'
]);

// --- Helpers ---
function getHeader(req, name) {
    const v = req.headers[name];
    return Array.isArray(v) ? v[0] : (v || '');
}

function extractHost(req) {
    // Proxy/CDN arkasında önce X-Forwarded-Host, yoksa Host.
    // Çoklu değer gelirse ilkini al.
    const raw = (getHeader(req, 'x-forwarded-host') || getHeader(req, 'host')).toLowerCase();
    const clean = raw.replace(/^\[|\]$/g, '').split(',')[0].trim();
    return clean.includes(':') ? clean.split(':')[0] : clean;
}

function logSuspicious(request, reason) {
    const time = new Date().toISOString();
    const ip = request.ip;
    const rawPath = (request.params && request.params.file) || (request.raw && request.raw.url) || '';
    const headers = JSON.stringify(request.headers);
    fs.appendFileSync(ACCESS_LOG, `${time} [SUSPICIOUS] reason=${reason} ip=${ip} path=${rawPath} headers=${headers}\n`);
}

// Weak ETag üretimi (boyut + mtime tabanlı)
function makeWeakETag(stat) {
    return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

// --- Fastify (HTTPS) ---
const fastify = Fastify({
    logger: false,
    trustProxy: true,
    https: {
        key: fs.readFileSync(KEY_PATH),
        cert: fs.readFileSync(CERT_PATH)
    }
});

// Global Host kontrolü
fastify.addHook('onRequest', async (request, reply) => {
    const host = extractHost(request);
    if (!ALLOWED_HOSTS.has(host)) {
        logSuspicious(request, `invalid_host:${host || 'missing'}`);
        return reply.code(403).send();
    }
});

// Ortak handler (GET & HEAD)
async function servePng(request, reply) {
    const raw = request.params.file || '';
    let file;
    try {
        file = decodeURIComponent(raw);
    } catch {
        logSuspicious(request, 'decode_error');
        return reply.code(404).send();
    }

    // Sadece .png izinli (uzantı kontrolü)
    if (!file.toLowerCase().endsWith('.png')) {
        logSuspicious(request, 'invalid_extension');
        return reply.code(404).send();
    }

    // Path traversal koruması (relative ile dışarı çıkışı engelle)
    const fullPath = path.resolve(IMAGES_DIR, file);
    const rel = path.relative(IMAGES_DIR, fullPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        logSuspicious(request, 'path_traversal');
        return reply.code(404).send();
    }

    // Dosya bilgisi
    let stat;
    try {
        stat = await fs.promises.stat(fullPath);
    } catch {
        logSuspicious(request, 'stat_error');
        return reply.code(404).send();
    }

    const etag = makeWeakETag(stat);
    const ims = getHeader(request, 'if-modified-since');
    const inm = getHeader(request, 'if-none-match');
    const lastModified = stat.mtime.toUTCString();

    // Basit conditional caching
    if (inm && inm === etag) {
        return reply.code(304).header('ETag', etag).header('Last-Modified', lastModified).send();
    }
    if (ims && new Date(ims).getTime() >= Math.floor(stat.mtimeMs)) {
        return reply.code(304).header('ETag', etag).header('Last-Modified', lastModified).send();
    }

    // Headerlar
    reply
        .header('Content-Type', 'image/png')
        .header('Content-Length', stat.size)
        .header('Last-Modified', lastModified)
        .header('ETag', etag)
        .header('Cache-Control', 'public, max-age=86400'); // 1 gün (ihtiyaca göre artırılabilir)

    // HEAD: gövde yok
    if (request.method === 'HEAD') {
        return reply.code(200).send();
    }

    // Daha az bellek kullanımı için Stream olarak gönder
    try {
        console.log(`[INFO] Image served: ${file} ip=${request.ip}`);
        const stream = fs.createReadStream(fullPath);
        return reply.send(stream);
    } catch {
        logSuspicious(request, 'read_stream_error');
        return reply.code(404).send();
    }
}

// Routes
fastify.get('/:file(.*)', servePng);

// GET/HEAD dışındaki istekler
fastify.all('*', (request, reply) => {
    logSuspicious(request, 'invalid_method');
    return reply.code(405).send();
});

// Listen
const PORT = 2096;
const HOST = '0.0.0.0';
fastify.listen({ port: PORT, host: HOST })
    .then(() => console.log(`Image server listening on https://${HOST}:${PORT}`))
    .catch(err => { console.error(err); process.exit(1); });
