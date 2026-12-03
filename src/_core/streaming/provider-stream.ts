type StreamItem<S> = S extends AsyncIterable<infer Item> ? Item : never;

type ProviderStream<Item> = AsyncIterable<Item> & { iterator?: () => AsyncIterator<Item> };

export function isStreamRequest<P extends { stream?: boolean | null }>(
  params: P,
): params is P & { stream: true } {
  return params.stream === true;
}

export function streamEndReason(finishReason: string | null, signal?: AbortSignal): string | null {
  return finishReason ?? (signal?.aborted ? "cancelled" : null);
}

export function instrumentProviderStream<S extends AsyncIterable<unknown>>(
  stream: S,
  meter: (source: AsyncIterable<StreamItem<S>>) => AsyncIterable<StreamItem<S>>,
): S {
  const providerStream = stream as ProviderStream<StreamItem<S>>;

  if (typeof providerStream.iterator !== "function") return meter(providerStream) as S;

  const originalIterator = providerStream.iterator.bind(providerStream);
  let instrumented = false;
  providerStream.iterator = () => {
    if (instrumented) return originalIterator();
    instrumented = true;
    return meter({ [Symbol.asyncIterator]: originalIterator })[Symbol.asyncIterator]();
  };

  return stream;
}
