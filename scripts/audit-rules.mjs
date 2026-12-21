#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const REQUIRED_FIELDS = ['id', 'name', 'category', 'version', 'type'];
const ENVELOPE_FIELDS = ['rsaKey', 'nonce', 'tag', 'payload'];
const RUNTIME_RULES = {
    sniff: { allowed: ['webview'], required: false },
    script: { allowed: ['js'], required: false },
    bt: { allowed: ['webview', 'js'], required: true },
    m3u8: { allowed: [], required: false },
};
const VALID_TYPES = new Set(Object.keys(RUNTIME_RULES));
const SEMVER = /^\d+\.\d+\.\d+$/;

function fail(message) {
    console.error(`ERROR: ${message}`);
    process.exit(1);
}

function parseArgs(argv) {
    let root = DEFAULT_ROOT;
    let format = 'text';
    let showPass = false;
    let only = [];

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--root') {
            root = path.resolve(argv[++index] || fail('--root requires a path'));
        } else if (arg.startsWith('--root=')) {
            root = path.resolve(arg.slice('--root='.length));
        } else if (arg === '--format') {
            format = argv[++index] || fail('--format requires text or json');
        } else if (arg.startsWith('--format=')) {
            format = arg.slice('--format='.length);
        } else if (arg === '--only') {
            only.push(...(argv[++index] || '').split(',').filter(Boolean));
        } else if (arg.startsWith('--only=')) {
            only.push(...arg.slice('--only='.length).split(',').filter(Boolean));
        } else if (arg === '--show-pass') {
            showPass = true;
        } else if (arg === '--help' || arg === '-h') {
            console.log('Usage: node scripts/audit-rules.mjs [--root PATH] [--format text|json] [--only category/id,...] [--show-pass]');
            process.exit(0);
        } else {
            fail(`unknown argument: ${arg}`);
        }
    }

    if (!['text', 'json'].includes(format)) fail('--format must be text or json');
    return { root, format, only: new Set(only), showPass };
}

function walk(dir, predicate, output = []) {
    if (!fs.existsSync(dir)) return output;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(fullPath, predicate, output);
        else if (entry.isFile() && predicate(fullPath)) output.push(fullPath);
    }
    return output;
}

function toPosix(value) {
    return value.split(path.sep).join('/');
}

function addMissingFields(rule, errors) {
    for (const field of REQUIRED_FIELDS) {
        if (!(field in rule)) errors.push(`missing required field: ${field}`);
    }
}

function validateRuntime(rule, errors) {
    const runtimeRule = RUNTIME_RULES[rule.type];
    if (!runtimeRule) {
        errors.push(`unsupported type: ${JSON.stringify(rule.type)}`);
        return;
    }

    const hasRuntime = rule.runtime !== undefined && rule.runtime !== null && rule.runtime !== '';
    if (runtimeRule.required && !hasRuntime) {
        errors.push(`type ${rule.type} requires runtime (${runtimeRule.allowed.join(' or ')})`);
    } else if (hasRuntime && !runtimeRule.allowed.includes(rule.runtime)) {
        errors.push(`runtime ${JSON.stringify(rule.runtime)} is invalid for type ${rule.type}`);
    }
}

function validateRuleShape(rule, fileId, category, errors, warnings) {
    addMissingFields(rule, errors);

    if (typeof rule.id !== 'number' || !Number.isInteger(rule.id)) {
        errors.push(`id must be an integer matching filename ${fileId}`);
    } else if (rule.id !== fileId) {
        errors.push(`id ${rule.id} does not match filename ${fileId}`);
    }
    if (typeof rule.name !== 'string' || !rule.name.trim()) errors.push('name must be a non-empty string');
    if (rule.category !== category) errors.push(`category ${JSON.stringify(rule.category)} does not match directory ${category}`);
    if (typeof rule.version !== 'string' || !SEMVER.test(rule.version)) {
        errors.push(`version must use x.y.z: ${JSON.stringify(rule.version)}`);
    }
    validateRuntime(rule, errors);

    if (rule.enabled === false) {
        warnings.push('source is disabled');
    }

    if (['sniff', 'script', 'bt'].includes(rule.type)) {
        if (typeof rule.script !== 'string' || !rule.script.trim()) {
            errors.push(`type ${rule.type} requires a non-empty script`);
        } else {
            try {
                new vm.Script(rule.script, { filename: `${category}/${fileId}.ori.json` });
            } catch (error) {
                errors.push(`script syntax error: ${error.message}`);
            }
        }
    } else if (rule.script !== undefined && rule.script !== null && rule.script !== '') {
        warnings.push(`type ${rule.type} normally should not contain script`);
    }

    if (rule.type === 'sniff' && rule.fieldMapping && Object.keys(rule.fieldMapping).length > 0) {
        warnings.push('sniff source has a non-empty fieldMapping');
    }
}

function validateEnvelope(orRule, oriStat, encryptedPath, errors, warnings) {
    if (!fs.existsSync(encryptedPath)) {
        errors.push(`missing encrypted artifact: ${path.basename(encryptedPath)}`);
        return;
    }

    let envelope;
    try {
        envelope = JSON.parse(fs.readFileSync(encryptedPath, 'utf8'));
    } catch (error) {
        errors.push(`encrypted artifact JSON error: ${error.message}`);
        return;
    }

    for (const field of ENVELOPE_FIELDS) {
        if (typeof envelope[field] !== 'string' || !envelope[field]) {
            errors.push(`encrypted artifact missing ${field}`);
        }
    }

    if (orRule) {
        for (const field of ['id', 'name', 'category', 'type', 'version']) {
            if (envelope[field] !== orRule[field]) {
                errors.push(`encrypted artifact ${field} is stale: ${JSON.stringify(envelope[field])} != ${JSON.stringify(orRule[field])}`);
            }
        }
    }

    const encryptedStat = fs.statSync(encryptedPath);
    if (encryptedStat.mtimeMs + 1000 < oriStat.mtimeMs) {
        warnings.push('encrypted artifact is older than its .ori.json');
    }
}

function validateIndex(rule, encryptedRelativePath, indexEntry, warnings) {
    if (!rule || rule.enabled === false) return;
    if (!indexEntry) {
        warnings.push('source is missing from index.json');
        return;
    }
    const expected = {
        name: rule.name,
        category: rule.category,
        type: rule.type,
        path: encryptedRelativePath,
        version: rule.version,
    };
    for (const [field, value] of Object.entries(expected)) {
        if (indexEntry[field] !== value) {
            warnings.push(`index.json ${field} is stale: ${JSON.stringify(indexEntry[field])}`);
        }
    }
}

function getStatus(errors, warnings, rule) {
    if (errors.length > 0) return 'FAIL';
    if (rule && rule.enabled === false) return 'SKIP';
    if (warnings.length > 0) return 'WARN';
    return 'PASS';
}

function auditRule(root, oriPath, indexMap) {
    const relativePath = toPosix(path.relative(root, oriPath));
    const pathParts = relativePath.split('/');
    const category = pathParts.length >= 3 ? pathParts[1] : '';
    const fileName = path.basename(oriPath);
    const fileIdRaw = fileName.replace(/\.ori\.json$/, '');
    const fileId = /^\d+$/.test(fileIdRaw) ? Number(fileIdRaw) : null;
    const errors = [];
    const warnings = [];
    let rule = null;
    let oriStat;

    if (pathParts.length !== 3) errors.push('path must match rules/<category>/<id>.ori.json');
    if (fileId === null) errors.push('filename must be a numeric ID');

    try {
        oriStat = fs.statSync(oriPath);
        rule = JSON.parse(fs.readFileSync(oriPath, 'utf8'));
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
            errors.push('rule root must be a JSON object');
            rule = null;
        }
    } catch (error) {
        errors.push(`JSON error: ${error.message}`);
    }

    const encryptedPath = oriPath.replace(/\.ori\.json$/, '.json');
    if (rule && fileId !== null && category) {
        validateRuleShape(rule, fileId, category, errors, warnings);
    }
    if (oriStat) validateEnvelope(rule, oriStat, encryptedPath, errors, warnings);
    if (rule && fileId !== null) {
        const encryptedRelativePath = relativePath.replace(/\.ori\.json$/, '.json');
        validateIndex(rule, encryptedRelativePath, indexMap.get(`${category}:${fileId}`), warnings);
    }

    return {
        key: fileId === null ? relativePath : `${category}/${fileId}`,
        category,
        id: fileId ?? fileIdRaw,
        name: rule?.name ?? '(invalid JSON)',
        version: rule?.version ?? null,
        path: relativePath,
        status: getStatus(errors, warnings, rule),
        errors,
        warnings,
    };
}

function loadIndex(root, globalErrors) {
    const indexPath = path.join(root, 'index.json');
    if (!fs.existsSync(indexPath)) {
        globalErrors.push('index.json is missing');
        return new Map();
    }
    try {
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        if (!Array.isArray(index.sources)) {
            globalErrors.push('index.json sources must be an array');
            return new Map();
        }
        return new Map(index.sources.map((source) => [`${source.category}:${source.id}`, source]));
    } catch (error) {
        globalErrors.push(`index.json JSON error: ${error.message}`);
        return new Map();
    }
}

function printText(report, showPass) {
    console.log(`Resource rule audit: ${report.root}`);
    console.log(`Rules: ${report.summary.total}, pass: ${report.summary.pass}, warn: ${report.summary.warn}, fail: ${report.summary.fail}, skip: ${report.summary.skip}`);
    if (report.globalErrors.length > 0) {
        console.log('\nGLOBAL FAILURES');
        for (const error of report.globalErrors) console.log(`- ${error}`);
    }

    const visible = report.results.filter((result) => showPass || !['PASS', 'SKIP'].includes(result.status));
    for (const result of visible) {
        console.log(`\n[${result.status}] ${result.key} ${result.name}${result.version ? ` v${result.version}` : ''}`);
        for (const error of result.errors) console.log(`  ERROR: ${error}`);
        for (const warning of result.warnings) console.log(`  WARN: ${warning}`);
    }
    console.log('\nNo network checks were performed. Validate live behavior separately for suspected failures.');
}

const options = parseArgs(process.argv.slice(2));
const rulesDir = path.join(options.root, 'rules');
if (!fs.existsSync(rulesDir)) fail(`rules directory not found: ${rulesDir}`);

const globalErrors = [];
const indexMap = loadIndex(options.root, globalErrors);
const oriFiles = walk(rulesDir, (file) => file.endsWith('.ori.json')).sort();
const generatedFiles = new Set(walk(rulesDir, (file) => file.endsWith('.json') && !file.endsWith('.ori.json')));
const expectedGeneratedFiles = new Set(oriFiles.map((file) => file.replace(/\.ori\.json$/, '.json')));

for (const generatedFile of generatedFiles) {
    if (!expectedGeneratedFiles.has(generatedFile)) {
        globalErrors.push(`orphan encrypted artifact without .ori.json: ${toPosix(path.relative(options.root, generatedFile))}`);
    }
}

let results = oriFiles.map((file) => auditRule(options.root, file, indexMap));
if (options.only.size > 0) {
    results = results.filter((result) => options.only.has(result.key) || options.only.has(String(result.id)));
}

const summary = {
    total: results.length,
    pass: results.filter((result) => result.status === 'PASS').length,
    warn: results.filter((result) => result.status === 'WARN').length,
    fail: results.filter((result) => result.status === 'FAIL').length,
    skip: results.filter((result) => result.status === 'SKIP').length,
};
const report = {
    root: options.root,
    generatedAt: new Date().toISOString(),
    globalErrors,
    summary,
    results,
};

if (options.format === 'json') console.log(JSON.stringify(report, null, 2));
else printText(report, options.showPass);

process.exit(globalErrors.length > 0 || summary.fail > 0 ? 1 : 0);
