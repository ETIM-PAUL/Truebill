import { createStore } from "./index.js";

const port = Number(process.env.PORT ?? 8787);
const dir = process.env.STORE_DIR ?? "./store-data";
createStore({ dir, allowOrigin: process.env.ALLOW_ORIGIN }).listen(port, () => {
  console.log(`truebill-store listening on :${port}, data in ${dir}`);
});
