import { restoreStores } from "./seed.js";

export default async function globalTeardown() {
  restoreStores();
}
