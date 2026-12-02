declare module "embedded:assets" {
  const assets: Record<string, import("./z85.mjs").PackedAsset>;
  export default assets;
}
