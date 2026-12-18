export interface FetchTextOptions {
  validate?: (text: string) => boolean;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}

export interface TaichungResourceSpec {
  pid: string;
  fallbackUrl: string;
  ext: '.json' | '.csv';
}

export interface TaichungFetchOptions {
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}

export function extractZipEntryText(buf: Buffer, ext?: string): string;
export function fetchText(
  url: string,
  timeoutMs?: number,
  attempts?: number,
  options?: FetchTextOptions
): Promise<string>;
export function fetchTaichungResource(
  spec: TaichungResourceSpec,
  options?: TaichungFetchOptions
): Promise<string>;
