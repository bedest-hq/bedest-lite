/** An inclusive byte range of an object, as in an HTTP Range request. */
export interface IByteRange {
  start: number;
  end: number;
}

/** A stored object, streamed (never buffered in memory) [BUG-18]. */
export interface IStoredObject {
  stream: ReadableStream<Uint8Array>;
  /** Bytes in `stream`, when the backend reports it. */
  contentLength?: number;
  contentType?: string;
  etag?: string;
  /** Set when `stream` is only a part of the object of `size` bytes. */
  range?: IByteRange & { size: number };
}

export interface IProvider {
  /** Throws when the backend is not usable (readiness probe). */
  healthCheck(): Promise<void>;
  upload(
    key: string,
    body: Buffer | ArrayBuffer,
    contentType: string,
  ): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * null when the object does not exist; other failures throw [BUG-18].
   * With `range` a provider returns that part and sets `range` on the
   * result; one that cannot may ignore it and return the whole object.
   */
  download(key: string, range?: IByteRange): Promise<IStoredObject | null>;
}
