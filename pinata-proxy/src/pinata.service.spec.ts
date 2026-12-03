import { Readable } from 'stream';
import { contentName, MAX_429_RETRIES, PinataService } from './pinata.service';

const config = { getOrThrow: () => 'dummy' } as any;
const content = Buffer.from('not really an image');

async function drain(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

function serviceWith(pin: (stream: Readable, options: any) => Promise<any>) {
  const service = new PinataService(config);
  const waits: number[] = [];
  service.sleep = async (ms) => void waits.push(ms);
  (service as any).pinata = { pinFileToIPFS: pin };
  return { service, waits };
}

describe('PinataService.uploadFile', () => {
  it('names the pin after the sha256 of the content', async () => {
    let seen: any;
    const { service } = serviceWith(async (stream, options) => {
      seen = options;
      await drain(stream);
      return { IpfsHash: 'Qm1' };
    });
    await expect(service.uploadFile(content)).resolves.toBe('Qm1');
    expect(seen.pinataMetadata.name).toBe(contentName(content));
    expect(seen.pinataMetadata.name).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives every 429 retry a fresh stream over the same bytes', async () => {
    const streams: Readable[] = [];
    const bodies: Buffer[] = [];
    const { service, waits } = serviceWith(async (stream) => {
      streams.push(stream);
      // Consume the stream fully, as a real request does before the 429 comes back.
      bodies.push(await drain(stream));
      if (streams.length < 3)
        throw new Error('Request failed with status code 429');
      return { IpfsHash: 'Qm2' };
    });
    await expect(service.uploadFile(content)).resolves.toBe('Qm2');
    expect(streams).toHaveLength(3);
    expect(new Set(streams).size).toBe(3);
    for (const body of bodies) expect(body.equals(content)).toBe(true);
    expect(waits).toEqual([5000, 10000]);
  });

  it('gives up after the retry limit and surfaces other errors at once', async () => {
    let calls = 0;
    const always429 = serviceWith(async () => {
      calls++;
      throw new Error('429');
    });
    await expect(always429.service.uploadFile(content)).rejects.toThrow('429');
    expect(calls).toBe(MAX_429_RETRIES + 1);

    calls = 0;
    const broken = serviceWith(async () => {
      calls++;
      throw new Error('boom');
    });
    await expect(broken.service.uploadFile(content)).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });
});
