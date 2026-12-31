import { SecretBinding, createRunCode, sealSecret } from '../../src/helpers/secrets';
import { isSameSecret, openSecret, isRunCode } from '../../src/helpers/secrets';
import { AiCredentials } from '../../src/helpers/constants';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';

const { env }: { env: Record<string, string> } = vi.hoisted(() => ({ env: {} }));

vi.mock('../../src/helpers/env', () => ({ env }));

describe('The secrets forge stores and the codes it makes', function () {
  const key: string = 'a1'.repeat(32);
  const otherKey: string = 'b2'.repeat(32);
  // NOTE: written out and made before the encryption moved here: a change that breaks them breaks every stored token
  const savedId: string = '5d0c7c1e-2f5b-4a39-8f0e-6a0b8c1d9e42';
  const savedSecret: string =
    'AAECAwQFBgcICQoLWDtHNf90zK3+FjsmijRAGXRTNVAkoEUsKWa2gHnOfpOkPm55MsClYt9lH+J/O3VUNi3rD6o=';

  const savedCode: string = '94dc4c0d378e86ff7b6633e53e1f41bafb94a0f72987d6ce9d1bde53974c316c';

  let binding: SecretBinding;
  let value: string;

  // NOTE: the same bytes with the one at `index` changed
  function changeByte(sealed: string, index: number): string {
    const bytes: Buffer = Buffer.from(sealed, 'base64');

    bytes[index] ^= 1;

    const changed: string = bytes.toString('base64');

    return changed;
  }

  beforeEach(function () {
    env.AI_CREDENTIALS_KEY = key;
    binding = { purpose: 'forge tests', owner: `test:${randomUUID()}` };
    value = `token-${randomUUID()}`;
  });

  it('should open a Claude token stored before the encryption was shared', function () {
    const opened: string = openSecret(
      { purpose: 'forge ai credentials', owner: `${savedId}:claude` },
      savedSecret,
    );

    expect(opened).toBe('sk-ant-oat01-saved-before-mcp-servers');
    expect(AiCredentials.SECRET_PURPOSE).toBe('forge ai credentials');
  });

  it('should make the run code it always made', function () {
    const code: string = createRunCode('forge run codes', savedId);

    expect(code).toBe(savedCode);
    expect(AiCredentials.RUN_CODE_PURPOSE).toBe('forge run codes');
  });

  it('should open what it sealed, and seal the same value differently each time', function () {
    const first: string = sealSecret(binding, value);
    const second: string = sealSecret(binding, value);

    expect(first).not.toBe(second);
    expect([openSecret(binding, first), openSecret(binding, second)]).toEqual([value, value]);
  });

  it.each([
    { name: 'another owner', change: { owner: 'test:someone-else' } },
    { name: 'another purpose', change: { purpose: 'forge other tests' } },
  ])('should not open a secret for $name', function ({ change }) {
    const sealed: string = sealSecret(binding, value);

    expect(() => openSecret({ ...binding, ...change }, sealed)).toThrow(
      'Unsupported state or unable to authenticate data',
    );
  });

  it('should not open a secret with another key', function () {
    const sealed: string = sealSecret(binding, value);

    env.AI_CREDENTIALS_KEY = otherKey;

    expect(() => openSecret(binding, sealed)).toThrow(
      'Unsupported state or unable to authenticate data',
    );
  });

  it.each([
    { name: 'iv', index: 0 },
    { name: 'tag', index: 12 },
    { name: 'encrypted value', index: 28 },
  ])('should not open a secret with a changed byte in its $name', function ({ index }) {
    const sealed: string = sealSecret(binding, value);
    const changed: string = changeByte(sealed, index);

    expect(() => openSecret(binding, changed)).toThrow(
      'Unsupported state or unable to authenticate data',
    );
  });

  it.each([
    { name: 'an empty text', sealed: '', message: 'Invalid initialization vector' },
    {
      name: 'a text shorter than the iv and the tag',
      sealed: 'AAECAwQFBgcICQoLWDtHNQ==',
      message: 'Invalid authentication tag length: 4',
    },
  ])('should not open $name', function ({ sealed, message }) {
    expect(() => openSecret(binding, sealed)).toThrow(message);
  });

  it('should take the code of a run for that run and purpose alone', function () {
    const runId: string = randomUUID();
    const code: string = createRunCode('forge run codes', runId);
    const otherRun: boolean = isRunCode('forge run codes', randomUUID(), code);
    const otherPurpose: boolean = isRunCode('forge other codes', runId, code);
    const cut: boolean = isRunCode('forge run codes', runId, code.slice(1));

    expect(isRunCode('forge run codes', runId, code)).toBe(true);
    expect([otherRun, otherPurpose, cut]).toEqual([false, false, false]);
  });

  it.each([
    { name: 'the same value', sent: 'secret-1', isSame: true },
    { name: 'another value as long', sent: 'secret-2', isSame: false },
    { name: 'a shorter value', sent: 'secret', isSame: false },
    { name: 'a longer value', sent: 'secret-11', isSame: false },
    { name: 'a value as long with more bytes', sent: 'secret-é', isSame: false },
    { name: 'an empty value', sent: '', isSame: false },
  ])('should answer $isSame for $name', function ({ sent, isSame }) {
    const answer: boolean = isSameSecret(sent, 'secret-1');

    expect(answer).toBe(isSame);
  });

  it('should neither seal nor open without a key', function () {
    const sealed: string = sealSecret(binding, value);

    env.AI_CREDENTIALS_KEY = '';

    expect(() => sealSecret(binding, value)).toThrow('AI_CREDENTIALS_KEY is not set');
    expect(() => openSecret(binding, sealed)).toThrow('AI_CREDENTIALS_KEY is not set');
  });
});
