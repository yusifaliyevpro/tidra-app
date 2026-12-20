import { vi } from "vitest";

// The network is off in tests, so every unfaked request would sit through the real retry delays.
vi.mock(import("@/engine/sleep"), () => ({ sleep: () => Promise.resolve() }));
