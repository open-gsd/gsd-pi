export const RTK_VERSION = '0.33.1'

// Hashes of the official release archives, verified against the downloaded bytes.
const releaseAssets = {
  '0.33.1': {
    'darwin-arm64': ['rtk-aarch64-apple-darwin.tar.gz', '4de8826d2f8d268b16829eb2498f39d4c2fb069d447256a6ff2797a519e1c019'],
    'darwin-x64': ['rtk-x86_64-apple-darwin.tar.gz', '14d0404ceec344094a5d24896b7a74966810ee6f566885c31f720b6a762a9d7d'],
    'linux-arm64': ['rtk-aarch64-unknown-linux-gnu.tar.gz', 'b26ce319fa27596376fd29eab8340ff62ca1066f773904e7d4ce154be81bcdb7'],
    'linux-x64': ['rtk-x86_64-unknown-linux-musl.tar.gz', '3fff5cf514bb89f3c286ede0a0b83db3515e370e3dc853258b151aeb4a6f5d00'],
    'win32-x64': ['rtk-x86_64-pc-windows-msvc.zip', 'c9040751e2b0225ca7cf65cc5c8be68349a43bf3cb4c85425fc2594f6eceadb7'],
  },
}

export function resolveRtkReleaseAsset(platform, arch, version = RTK_VERSION) {
  const asset = releaseAssets[version]?.[`${platform}-${arch}`]
  if (!asset) return null

  const [name, sha256] = asset
  const url = `https://github.com/rtk-ai/rtk/releases/download/v${version}/${name}`
  return { name, sha256, url }
}
