import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// Supply-chain regressions (audit L0-03 / P4B-17): the end-of-life NestJS 8 line and the
// Pinata SDK with its vulnerable axios 0.21 / form-data 2.5 must not come back.
const root = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const installed = (name: string): string | undefined => {
  const file = join(root, 'node_modules', name, 'package.json');
  return existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8')).version
    : undefined;
};
const major = (v: string) => Number(v.split('.')[0]);

describe('production dependencies', () => {
  it('run on a maintained NestJS major', () => {
    for (const name of [
      '@nestjs/common',
      '@nestjs/core',
      '@nestjs/platform-express',
    ]) {
      expect(major(installed(name))).toBeGreaterThanOrEqual(11);
    }
  });

  it('do not include the Pinata SDK, axios or form-data', () => {
    for (const name of ['@pinata/sdk', 'axios', 'form-data']) {
      expect(pkg.dependencies[name]).toBeUndefined();
    }
    expect(installed('@pinata/sdk')).toBeUndefined();
  });
});
