export type HappyDOMWindow = globalThis.Window & typeof globalThis & {
  close(): Promise<void>;
  happyDOM: {
    waitUntilComplete(): Promise<void>;
    cancelAsync(): Promise<void>;
    abort(): Promise<void>;
  };
};

export const Window: {
  new (options?: Record<string, unknown>): HappyDOMWindow;
};
export type Window = HappyDOMWindow;
