// Static contracts between the pieces of the project. Nothing here starts a server or a browser.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { builtinModules } = require('module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const pkg = JSON.parse(read('package.json'));

// Vendored third-party bundle (Socket.IO client): not our code, so it is pinned by hash instead of policed.
const SOCKET_IO_BUNDLE = 'src/desktop/ui/socket.io.js';
const VENDORED = [SOCKET_IO_BUNDLE];

const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    return entry.isDirectory() ? walk(rel) : [rel];
});
const jsFiles = (dir) => walk(dir).filter((f) => /\.jsx?$/.test(f) && !VENDORED.includes(f));

// First capture group of `regex` in file `rel`, or a failure that says which pattern stopped matching.
const capture = (rel, regex) => {
    const m = regex.exec(read(rel));
    if (!m) throw new Error(`${rel}: nothing matches ${regex}; update tests/architecture.test.js with the file`);
    return m[1];
};

// vite.config.js is an ES module and Jest runs CommonJS, so evaluate its default-exported object directly.
const loadViteConfig = () => {
    const body = read('vite.config.js')
        .replace(/^import .*$/gm, '')
        .replace('export default defineConfig(', 'return (');
    return new Function('react', 'path', '__dirname', body)(() => ({}), path, ROOT);
};

// src/server/config.js as shipped: no ambient SERVER_*/SESSION_* variables and no .env file.
const loadDefaultConfig = () => {
    const keys = ['SERVER_PORT', 'SERVER_HOST', 'SERVER_CORS_ORIGIN', 'SESSION_TIMEOUT'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    keys.forEach((k) => delete process.env[k]);
    try {
        let cfg;
        jest.isolateModules(() => {
            jest.doMock('dotenv', () => ({ config: () => ({}) }));
            cfg = require('../src/server/config');
        });
        return cfg;
    } finally {
        jest.dontMock('dotenv');
        keys.forEach((k) => {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        });
    }
};

describe('configuration', () => {
    test('process.env is read only by src/server/config.js, which loads dotenv', () => {
        const offenders = jsFiles('src').filter((f) => f !== 'src/server/config.js' && /\bprocess\.env\b/.test(read(f)));
        expect(offenders).toEqual([]);
        expect(read('src/server/config.js')).toMatch(/require\(['"]dotenv['"]\)\.config\(\)/);
    });

    test('server defaults, vite dev server, proxy targets and client URLs agree on ports', () => {
        const cfg = loadDefaultConfig();
        const server = `http://localhost:${cfg.port}`;
        const vite = loadViteConfig();
        expect(cfg.corsOrigin).toBe(`http://localhost:${vite.server.port}`);
        expect(vite.server.proxy['/api']).toBe(server);
        expect(vite.server.proxy['/socket.io']).toMatchObject({ target: server, ws: true });
        expect(capture('src/desktop/ui/app.js', /serverUrl:\s*'([^']+)'/)).toBe(server);
        expect(capture('src/mobile/App.jsx', /SERVER_URL\s*=\s*'([^']+)'/)).toBe(server);
    });

    test('.env.example documents every variable config.js reads, with the shipped defaults', () => {
        const example = Object.fromEntries(read('.env.example').split('\n')
            .filter((line) => /^[A-Z_]+=/.test(line))
            .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));
        const used = [...read('src/server/config.js').matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]);
        expect(used.length).toBeGreaterThan(0);
        used.forEach((key) => expect(example).toHaveProperty(key));

        const cfg = loadDefaultConfig();
        expect(Number(example.SERVER_PORT)).toBe(Number(cfg.port));
        expect(example.SERVER_CORS_ORIGIN).toBe(cfg.corsOrigin);
        expect(Number(example.SESSION_TIMEOUT)).toBe(cfg.sessionTimeout);
        expect(['localhost', '127.0.0.1', '::1']).toContain(example.SERVER_HOST); // copying it must not expose the server
    });
});

describe('entry points', () => {
    test('package.json scripts and main point at files that exist', () => {
        const targets = [pkg.main, ...Object.values(pkg.scripts).flatMap((cmd) => cmd.split(/\s+/).filter((t) => t.startsWith('src/')))];
        expect(targets.length).toBeGreaterThan(1);
        targets.forEach((file) => expect({ file, exists: exists(file) }).toEqual({ file, exists: true }));
        expect(pkg.scripts.test).toBe('jest');
    });

    test('the mobile build is rooted at src/mobile, enters through an existing script and writes to gitignored dist/mobile', () => {
        const vite = loadViteConfig();
        expect(vite.root).toBe('src/mobile');
        const entry = capture(`${vite.root}/index.html`, /<script[^>]*\ssrc="([^"]+)"/);
        expect(exists(path.posix.join(vite.root, entry))).toBe(true);
        expect(path.posix.join(vite.root, vite.build.outDir)).toBe('dist/mobile');
        expect(read('.gitignore').split('\n').map((l) => l.trim())).toContain('dist');
    });
});

describe('dependencies', () => {
    const builtins = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));
    // Deliberately not in package.json: `electron` is the runtime that launches src/desktop/main.js, and
    // `robotjs` is an optional native module that keystroke-simulator.js loads inside try/catch.
    const PROVIDED_AT_RUNTIME = new Set(['electron', 'robotjs']);
    const runtime = new Set(Object.keys(pkg.dependencies));
    const everything = new Set([...runtime, ...Object.keys(pkg.devDependencies)]);

    // Bare package names imported or required by `files`, as {file, name} pairs.
    const imports = (files) => files.flatMap((file) => [...read(file).matchAll(/(?:\brequire\(|\bimport\(|\bfrom\s+|\bimport\s+)['"]([^'"]+)['"]/g)]
        .map((m) => m[1].replace(/^node:/, ''))
        .filter((spec) => !spec.startsWith('.') && !spec.startsWith('/') && !builtins.has(spec) && !builtins.has(spec.split('/')[0]))
        .map((spec) => ({ file, name: spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0] })));
    const undeclared = (files, allowed) => imports(files).filter(({ name }) => !allowed.has(name) && !PROVIDED_AT_RUNTIME.has(name));

    test('code under src/ imports only packages listed under dependencies', () => {
        const files = jsFiles('src');
        expect(imports(files).length).toBeGreaterThan(0);
        expect(undeclared(files, runtime)).toEqual([]);
    });

    test('tests and build config import only packages declared in package.json', () => {
        const files = [...jsFiles('tests'), 'vite.config.js'];
        expect(imports(files).length).toBeGreaterThan(0);
        expect(undeclared(files, everything)).toEqual([]);
    });
});

describe('vendored code', () => {
    test('the Socket.IO client bundle in src/desktop/ui is identical to the pinned release', () => {
        // Pin: change it only when deliberately upgrading the bundle (and socket.io-client in package.json with it).
        const text = read(SOCKET_IO_BUNDLE).replace(/\r\n/g, '\n'); // tolerate core.autocrlf checkouts
        const sha256 = crypto.createHash('sha256').update(text).digest('hex');
        expect(sha256).toBe('72a57408c85583436488d4dc29231cbb9b805b6e9bec8c7a73a43ff7f21f6c95');
    });
});
