import type { ProviderStreams } from "../types.js";
import { lazyApi } from "./lazy.js";

export const googleInteractionsApi = (): ProviderStreams => lazyApi(() => import("./google-interactions.js"));
