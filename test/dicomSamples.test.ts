import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dicom2jsonFromBuffer } from '../src/tools/dicom2json';

const SAMPLES_ROOT = resolve(__dirname, '../dicomSamples');

// Published vendor demo images (Rubo Medical viewer demos, Medistim VeriQ demo case) that carry
// no de-identification flag. Every other sample must set Patient Identity Removed (0012,0062) to YES.
const PUBLIC_DEMO_SAMPLES: ReadonlySet<string> = new Set([
    'bad/0002.DCM',
    'bad/0003.DCM',
    'bad/0004.DCM',
    'other/0002.DCM',
    'other/0002d.DCM',
    'other/0003.DCM',
    'other/0004.DCM',
    'other/ttfm.dcm',
]);

function listSamples(): string[] {
    return readdirSync(SAMPLES_ROOT, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.dcm'))
        .map(entry => relative(SAMPLES_ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
        .sort();
}

function patientIdentityRemoved(relPath: string): unknown {
    const parsed = dicom2jsonFromBuffer(readFileSync(join(SAMPLES_ROOT, relPath)));
    if (!parsed.ok) return `parse failed: ${parsed.error.message}`;
    return parsed.value.data['00120062']?.Value?.[0];
}

describe('dicomSamples', () => {
    const samples = listSamples();

    it('finds the sample files', () => {
        expect(samples.length).toBeGreaterThan(PUBLIC_DEMO_SAMPLES.size);
    });

    it('lists only demo samples that exist', () => {
        const missing = [...PUBLIC_DEMO_SAMPLES].filter(path => !samples.includes(path));
        expect(missing).toEqual([]);
    });

    it.each(samples.filter(path => !PUBLIC_DEMO_SAMPLES.has(path)))('%s sets Patient Identity Removed to YES', relPath => {
        expect(patientIdentityRemoved(relPath)).toBe('YES');
    });
});
