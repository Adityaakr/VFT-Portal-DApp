import {
  contentName,
  MAX_429_RETRIES,
  MAX_ANSWER_BYTES,
  PINATA_PIN_FILE_URL,
  PinataError,
  PinataService,
} from './pinata.service';

const KEY = 'api-key-1234';
const SECRET = 'secret-key-5678';
const config = {
  getOrThrow: (name: string) =>
    name === 'PINATA_API_KEY'
      ? KEY
      : name === 'PINATA_SECRET_API_KEY'
        ? SECRET
        : '',
} as any;
const content = Buffer.from('not really an image');
const HASH = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';

const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function serviceWith(answer: (call: number, init: any) => Promise<Response>) {
  const service = new PinataService(config);
  const waits: number[] = [];
  const calls: { url: string; init: any }[] = [];
  service.sleep = async (ms) => void waits.push(ms);
  service.fetch = async (url, init) => {
    calls.push({ url, init });
    return answer(calls.length, init);
  };
  return { service, waits, calls };
}

describe('PinataService.uploadFile', () => {
  it('posts the bytes, a sha256 pin name and the keys as headers to pinFileToIPFS', async () => {
    const { service, calls } = serviceWith(async () =>
      json(200, { IpfsHash: HASH }),
    );
    await expect(service.uploadFile(content)).resolves.toBe(HASH);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toBe(PINATA_PIN_FILE_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      pinata_api_key: KEY,
      pinata_secret_api_key: SECRET,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const form: FormData = init.body;
    const file = form.get('file') as File;
    expect(Buffer.from(await file.arrayBuffer()).equals(content)).toBe(true);
    expect(file.name).toBe(contentName(content));
    expect(JSON.parse(form.get('pinataMetadata') as string)).toEqual({
      name: contentName(content),
    });
    expect(contentName(content)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(form.get('pinataOptions') as string)).toEqual({
      cidVersion: 0,
    });
  });

  it('retries an HTTP 429 by status, whatever its body is, with a fresh body each time', async () => {
    // The SDK this replaces turned a 429 with a JSON body into an error without a message, so
    // its "message includes 429" retry never fired.
    const bodies: Buffer[] = [];
    const { service, waits, calls } = serviceWith(async (n, init) => {
      const file = (init.body as FormData).get('file') as File;
      bodies.push(Buffer.from(await file.arrayBuffer()));
      return n < 3
        ? json(429, { error: { reason: 'RATE_LIMITED' } })
        : json(200, { IpfsHash: HASH });
    });
    await expect(service.uploadFile(content)).resolves.toBe(HASH);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.init.body)).size).toBe(3);
    for (const body of bodies) expect(body.equals(content)).toBe(true);
    expect(waits).toEqual([5000, 10000]);
  });

  it('gives up after the retry limit and surfaces other errors at once', async () => {
    const always429 = serviceWith(async () => json(429, 'slow down'));
    const e = await always429.service.uploadFile(content).catch((x) => x);
    expect(e).toBeInstanceOf(PinataError);
    expect(e.status).toBe(429);
    expect(always429.calls).toHaveLength(MAX_429_RETRIES + 1);

    for (const answer of [
      async () => json(500, 'boom'),
      async () => json(200, 'not json'),
      async () => json(200, { IpfsHash: '<script>' }),
      async () => json(200, {}),
      async () => {
        throw new TypeError('fetch failed');
      },
    ]) {
      const broken = serviceWith(answer);
      await expect(broken.service.uploadFile(content)).rejects.toBeInstanceOf(
        PinataError,
      );
      expect(broken.calls).toHaveLength(1);
      expect(broken.waits).toEqual([]);
    }
  });

  it('never puts the keys into an error message and bounds what it reads', async () => {
    const echo = serviceWith(async () =>
      json(401, `bad key ${KEY} / ${SECRET}\n\u0000x`),
    );
    const e = await echo.service.uploadFile(content).catch((x) => x);
    expect(e.message).toContain('HTTP 401');
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain(SECRET);
    expect(e.message).not.toMatch(/[\u0000-\u001F]/);

    const huge = serviceWith(async () =>
      json(200, 'x'.repeat(MAX_ANSWER_BYTES + 1)),
    );
    await expect(huge.service.uploadFile(content)).rejects.toThrow(
      /answer larger than/,
    );
  });
});
