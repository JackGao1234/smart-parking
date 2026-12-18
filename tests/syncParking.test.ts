import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  extractZipEntryText,
  fetchTaichungResource,
  fetchText
} from '../scripts/sync-live-parking.mjs';

interface ZipFixtureEntry {
  name: string;
  content: string;
  method?: 0 | 8;
  useDataDescriptor?: boolean;
}

function buildZip(entries: ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const raw = Buffer.from(entry.content, 'utf8');
    const data = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const flags = entry.useDataDescriptor ? 0x0808 : 0x0800;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(entry.useDataDescriptor ? 0 : data.length, 18);
    lh.writeUInt32LE(entry.useDataDescriptor ? 0 : raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    const dd = entry.useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.useDataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(data.length, 8);
      dd.writeUInt32LE(raw.length, 12);
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    localParts.push(lh, nameBuf, data, dd);
    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + data.length + dd.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('extractZipEntryText', () => {
  it('能解開 DEFLATE 壓縮與含 data descriptor 的串流 ZIP', () => {
    const zip = buildZip([
      {
        name: '0_臺中市路外剩餘車位.JSON',
        content: '[{"ID":"1003","AvailableCarRGB":"G"}]',
        method: 8,
        useDataDescriptor: true
      }
    ]);
    expect(extractZipEntryText(zip, '.json')).toBe('[{"ID":"1003","AvailableCarRGB":"G"}]');
  });

  it('能解開無壓縮（STORED）並依副檔名挑選目標檔案，略過目錄與 __MACOSX', () => {
    const zip = buildZip([
      { name: '__MACOSX/data.csv', content: 'junk', method: 0 },
      { name: 'readme.txt', content: 'hello', method: 0 },
      { name: '0_座標.CSV', content: 'a,b\n1,2\n', method: 0 }
    ]);
    expect(extractZipEntryText(zip, '.csv')).toBe('a,b\n1,2\n');
  });

  it('格式錯誤或找不到對應副檔名時拋出錯誤', () => {
    expect(() => extractZipEntryText(Buffer.from('not a zip'), '.json')).toThrow(/不是有效的 ZIP/);
    const zip = buildZip([{ name: 'readme.txt', content: 'hi', method: 0 }]);
    expect(() => extractZipEntryText(zip, '.json')).toThrow(/找不到符合的檔案/);
  });
});

describe('fetchText 重試與內容驗證', () => {
  it('HTTP 200 但內容不完整（例如 0 筆 XML）時會自動重試直到成功', async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls++;
      const body = calls < 3 ? '<DATA></DATA>' : '<DATA><ROAD><roadSegID>1</roadSegID></ROAD></DATA>';
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const xml = await fetchText('https://example.test/road.xml', 5000, 3, {
      validate: (t) => t.includes('<ROAD>'),
      fetchImpl: mockFetch,
      retryDelayMs: 0
    });
    expect(calls).toBe(3);
    expect(xml).toContain('<ROAD>');
  });

  it('連續回傳空內容時在重試耗盡後報錯', async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls++;
      return new Response('', { status: 200 });
    }) as typeof fetch;

    await expect(
      fetchText('https://example.test/empty.xml', 5000, 2, {
        fetchImpl: mockFetch,
        retryDelayMs: 0
      })
    ).rejects.toThrow(/回應內容為空或不完整/);
    expect(calls).toBe(2);
  });
});

describe('fetchTaichungResource 主來源與備援', () => {
  const spec = {
    pid: 'test-pid',
    fallbackUrl: 'https://newdatacenter.taichung.gov.tw/api/v1/no-auth/resource.download?rid=test-rid',
    ext: '.json' as const
  };

  it('opendata ZIP 正常時直接採用，不打已逾時的舊網域', async () => {
    const requested: string[] = [];
    const zip = buildZip([{ name: '0_live.JSON', content: '[{"ID":"1"}]' }]);
    const mockFetch = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(new Uint8Array(zip), { status: 200 });
    }) as typeof fetch;

    const text = await fetchTaichungResource(spec, { fetchImpl: mockFetch, retryDelayMs: 0 });
    expect(text).toBe('[{"ID":"1"}]');
    expect(requested).toEqual([
      'https://opendata.taichung.gov.tw/api/v1/dataset.all.resource.download?pid=test-pid'
    ]);
  });

  it('opendata 失敗時會回退到舊網域', async () => {
    const requested: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      requested.push(u);
      if (u.includes('opendata.taichung.gov.tw')) {
        return new Response('err', { status: 503 });
      }
      return new Response('[{"ID":"2"}]', { status: 200 });
    }) as typeof fetch;

    const text = await fetchTaichungResource(spec, { fetchImpl: mockFetch, retryDelayMs: 0 });
    expect(text).toBe('[{"ID":"2"}]');
    expect(requested.some((u) => u.includes('newdatacenter.taichung.gov.tw'))).toBe(true);
  });

  it('opendata 回傳毀損 ZIP 時會先重試，成功就不必回退', async () => {
    let calls = 0;
    const goodZip = buildZip([{ name: '0_live.JSON', content: '[{"ID":"3"}]' }]);
    const mockFetch = (async () => {
      calls++;
      if (calls === 1) return new Response('corrupted', { status: 200 });
      return new Response(new Uint8Array(goodZip), { status: 200 });
    }) as typeof fetch;

    const text = await fetchTaichungResource(spec, { fetchImpl: mockFetch, retryDelayMs: 0 });
    expect(calls).toBe(2);
    expect(text).toBe('[{"ID":"3"}]');
  });

  it('主來源與備援皆失敗時拋出合併錯誤訊息', async () => {
    const mockFetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
    await expect(
      fetchTaichungResource(spec, { fetchImpl: mockFetch, retryDelayMs: 0 })
    ).rejects.toThrow(/主來源失敗.*備援失敗/);
  });
});
