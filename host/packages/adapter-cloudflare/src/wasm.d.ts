/** A `.wasm` import: Workers compile it at deploy time and hand the module over. */
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
