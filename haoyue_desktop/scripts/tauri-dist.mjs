#!/usr/bin/env node
// Windows 下打包 NSIS 安装器（对应 `pnpm desktop:rust:dist`）。
//
// 背景：Tauri CLI 首次打包时会从 GitHub Releases 下载 NSIS 3.13 与 nsis_tauri_utils 插件，
// 国内网络常直连超时；而 CLI 内建的 TAURI_BUNDLER_TOOLS_GITHUB_MIRROR 走镜像下载后，
// 解压出的目录 rename 成 NSIS-3.13 时又可能被杀软扫描句柄占用而报「拒绝访问 (os error 5)」。
// 本脚本先把工具链与插件放到 Tauri CLI 约定的缓存目录（带哈希校验），
// 再通过 NSIS_PATH 直接指向已解压的 NSIS 目录，绕开 CLI 的下载与 rename 环节。
// 其他平台直接透传给 `tauri build`。
//
// Windows 安装器签名（可选）：设置 `WINDOWS_CSC_LINK`（或 `CSC_LINK`）后，
// 脚本按 electron-builder 约定解析证书（文件路径 / URL / Base64 的 .pfx），
// 临时导入当前用户证书存储，通过 `--config` 把 `bundle.windows.certificateThumbprint`
// 等传给 Tauri（签名由 Tauri CLI 调用 signtool 完成），构建结束后移除临时证书。
// 密码取 `WINDOWS_CSC_KEY_PASSWORD`（或 `CSC_KEY_PASSWORD`），经环境变量传递，
// 不出现在命令行参数里。未设置时行为与之前完全一致（不签名）。
//
// 体积优化（CPU 精简默认包 + CUDA12 扩展包）：
// - `runtime/win-x64` 的 `runtimes/win-x64/native/cuda12`（约 505 MB，占 Runtime 83%）不打进安装器，
//   安装器只包含 CPU 原生后端（`runtime-slim/win-x64`，见 tauri.windows.conf.json），由
//   `build.py` 仍按 Cuda12 发布 Runtime，此处仅做打包期拆分，不改变 Runtime 构建口径；
// - CUDA12 目录另行打成 `dist/Haoyue-Cuda12-Extension-<版本>-win-x64.zip` 作为独立 Release 资产，
//   应用内「关于 → 本地模型 GPU 加速（CUDA 12）」按需下载、校验并解压回 Runtime 目录。
//   缺失该目录时 Runtime 自动退回 CPU 推理。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_SOURCE_REL = 'runtime/win-x64';
const SLIM_RUNTIME_REL = 'runtime-slim/win-x64';
const CUDA_NATIVE_REL = 'runtimes/win-x64/native/cuda12';
const EXTENSION_OUT_REL = 'dist';
const EXTENSION_PREFIX = 'Haoyue-Cuda12-Extension-';

const NSIS_ZIP_URL =
  'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip';
const NSIS_ZIP_SHA1 = 'DB14F8AF2EA346B786C6AE19343F61AAF5E09B8E';
const PLUGIN_ZIP_URL =
  'https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.6.1/nsis_tauri_utils.zip';
const PLUGIN_ZIP_SHA256 = '83AEDE92017AC290A7F2BD606B01950CAB2C0E88093D5F2DC9D2AE83BD94DB96';
const PLUGIN_DLL_SHA256 = {
  'x86-unicode': 'FC918620B9B0CF5166BF2D341E961C60A10B27161F668225E6BFF41E5371A8B9',
  'x86-ansi': 'F4987CF181A1B52DCDCE0FC0CE5E1674BEE9B6D10BDA9BFD69E136B36D517014',
  'amd64-unicode': '5DC24F5CEB783D7E90BFBE62548CFBB059B1CB9AD7618CBDBFA28FA5D3B992D6',
};

function log(message) {
  console.log(`[tauri-dist] ${message}`);
}

function fail(message) {
  console.error(`[tauri-dist] ${message}`);
  process.exit(1);
}

function hashFile(file, algorithm) {
  return createHash(algorithm).update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) return result.status;
  return 0;
}

function candidateUrls(url) {
  const urls = [];
  const template = process.env.TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE;
  const mirror = process.env.TAURI_BUNDLER_TOOLS_GITHUB_MIRROR;
  if (template) {
    const match = url.match(
      /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.*)$/,
    );
    if (match) {
      urls.push(
        template
          .replace('<owner>', match[1])
          .replace('<repo>', match[2])
          .replace('<version>', match[3])
          .replace('<asset>', match[4]),
      );
    }
  }
  if (mirror) urls.push(`${mirror.replace(/\/$/, '')}/${url}`);
  urls.push(url);
  return urls;
}

/** 依次尝试镜像与源站下载并校验哈希，返回本地临时 zip 路径。 */
async function downloadVerified(url, algorithm, expected) {
  for (const candidate of candidateUrls(url)) {
    try {
      log(`下载 ${candidate}`);
      const response = await fetch(candidate, { redirect: 'follow' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const actual = createHash(algorithm).update(buffer).digest('hex').toUpperCase();
      if (expected && actual !== expected) throw new Error(`哈希不匹配: ${actual}`);
      const file = path.join(os.tmpdir(), `haoyue-${path.basename(new URL(url).pathname)}`);
      fs.writeFileSync(file, buffer);
      return file;
    } catch (error) {
      log(`失败（${candidate}）：${error.message}`);
    }
  }
  fail(`无法下载并校验 ${url}，请检查网络或手动准备 NSIS 缓存后重试`);
}

function hashesMatch(files) {
  return files.every(([file, algorithm, expected]) => {
    return fs.existsSync(file) && hashFile(file, algorithm) === expected;
  });
}

async function preparePlugin(cacheRoot) {
  const pluginDir = path.join(cacheRoot, 'NSIS-plugins', 'nsis_tauri_utils-0.6.1');
  const files = Object.entries(PLUGIN_DLL_SHA256).map(([arch, hash]) => [
    path.join(pluginDir, 'Plugins', arch, 'nsis_tauri_utils.dll'),
    'sha256',
    hash,
  ]);
  if (hashesMatch(files)) return;
  log('准备 nsis_tauri_utils 插件缓存');
  const zip = await downloadVerified(PLUGIN_ZIP_URL, 'sha256', PLUGIN_ZIP_SHA256);
  fs.rmSync(pluginDir, { recursive: true, force: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  if (run('tar.exe', ['-xf', zip, '-C', pluginDir]) !== 0) fail('解压 nsis_tauri_utils 插件失败');
  if (!hashesMatch(files)) fail('nsis_tauri_utils 插件解压后哈希校验失败');
}

async function prepareNsis(cacheRoot) {
  const nsisDir = path.join(cacheRoot, 'NSIS-3.13');
  const required = ['makensis.exe', 'Bin\\makensis.exe', 'Include\\MUI2.nsh', 'Stubs\\lzma-x86-unicode'];
  if (required.every((file) => fs.existsSync(path.join(nsisDir, file)))) return nsisDir;
  log('准备 NSIS 3.13 工具链缓存');
  const zip = await downloadVerified(NSIS_ZIP_URL, 'sha1', NSIS_ZIP_SHA1);
  const staging = path.join(cacheRoot, `nsis-staging-${Date.now()}`);
  fs.mkdirSync(staging, { recursive: true });
  if (run('tar.exe', ['-xf', zip, '-C', staging]) !== 0) fail('解压 NSIS 失败');
  const extracted = path.join(staging, 'nsis-3.13');
  if (!fs.existsSync(extracted)) fail('NSIS 压缩包结构异常，未找到 nsis-3.13 目录');
  // 解压后的可执行文件可能被杀软短暂扫描占用，rename 失败时退化为副本搬移。
  fs.rmSync(nsisDir, { recursive: true, force: true });
  try {
    fs.renameSync(extracted, nsisDir);
  } catch {
    fs.cpSync(extracted, nsisDir, { recursive: true });
  }
  fs.rmSync(staging, { recursive: true, force: true });
  return nsisDir;
}

const DEFAULT_TIMESTAMP_URL = 'http://timestamp.digicert.com';

function readAppVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) {
    fail(`package.json 版本号无效：${version}`);
  }
  return version;
}

/**
 * 生成 CPU 精简 Runtime 暂存目录（`runtime-slim/win-x64`）：从 `runtime/win-x64` 复制，
 * 仅跳过 `runtimes/win-x64/native/cuda12`。tauri.windows.conf.json 把该目录作为 resources 打入安装器。
 */
function prepareSlimRuntime() {
  const source = path.join(root, RUNTIME_SOURCE_REL);
  const dest = path.join(root, SLIM_RUNTIME_REL);
  if (!fs.existsSync(path.join(source, 'haoyue.exe'))) {
    fail(`缺少 Runtime：${source}\\haoyue.exe（请先运行 build.py 或准备 runtime/win-x64）`);
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  let copied = 0;
  fs.cpSync(source, dest, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(source, src).split(path.sep).join('/');
      if (rel === CUDA_NATIVE_REL || rel.startsWith(`${CUDA_NATIVE_REL}/`)) return false;
      copied += 1;
      return true;
    },
  });
  const sourceBytes = directorySize(source);
  const slimBytes = directorySize(dest);
  log(
    `CPU 精简 Runtime 暂存完成：${SLIM_RUNTIME_REL}（${(slimBytes / 1024 / 1024).toFixed(1)} MiB，源 ${(sourceBytes / 1024 / 1024).toFixed(1)} MiB，已跳过 ${CUDA_NATIVE_REL}）`,
  );
  return { source, dest, cudaDir: path.join(source, CUDA_NATIVE_REL) };
}

function directorySize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

/** 把 CUDA12 原生后端打成独立扩展包（`dist/Haoyue-Cuda12-Extension-<版本>-win-x64.zip`）。 */
function buildCudaExtension(cudaDir, version) {
  const outDir = path.join(root, EXTENSION_OUT_REL);
  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, `${EXTENSION_PREFIX}${version}-win-x64.zip`);
  fs.rmSync(zipPath, { force: true });
  if (!fs.existsSync(cudaDir)) {
    log(`未找到 ${CUDA_NATIVE_REL}，跳过 CUDA12 扩展包（当前 Runtime 为纯 CPU 构建）`);
    return null;
  }
  log(`打包 CUDA12 扩展包（${CUDA_NATIVE_REL}）→ ${path.relative(root, zipPath)}`);
  const status = run('tar.exe', [
    '-a',
    '-c',
    '-f',
    zipPath,
    '-C',
    path.join(root, RUNTIME_SOURCE_REL),
    CUDA_NATIVE_REL,
  ]);
  if (status !== 0 || !fs.existsSync(zipPath)) fail('创建 CUDA12 扩展包失败（tar.exe）');
  const mib = fs.statSync(zipPath).size / 1024 / 1024;
  log(`CUDA12 扩展包 ${mib.toFixed(1)} MiB：${path.relative(root, zipPath)}`);
  return zipPath;
}

function findBuiltInstaller() {
  const dir = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
  if (!fs.existsSync(dir)) return null;
  return (
    fs
      .readdirSync(dir)
      .filter((name) => /^Haoyue_.*_x64-setup\.exe$/.test(name))
      .map((name) => path.join(dir, name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null
  );
}

function signingEnv(env) {
  const link = env.WINDOWS_CSC_LINK || env.CSC_LINK || '';
  const password = env.WINDOWS_CSC_KEY_PASSWORD || env.CSC_KEY_PASSWORD || '';
  return { link: link.trim(), password };
}

/**
 * 解析 CSC_LINK：支持本地路径、http(s) URL 与 Base64 编码的 .pfx。
 * 返回 { file, temporary }，其中 temporary 为 true 时需在清理阶段删除。
 */
async function resolveCertificateFile(link, tempPrefix) {
  if (/^https?:\/\//i.test(link)) {
    log(`下载签名证书 ${link.replace(/[?#].*$/, '')}`);
    let response;
    try {
      response = await fetch(link, { redirect: 'follow' });
    } catch (error) {
      fail(`下载签名证书失败：${error.message}`);
    }
    if (!response.ok) fail(`下载签名证书失败：HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    const file = `${tempPrefix}.pfx`;
    fs.writeFileSync(file, buffer);
    return { file, temporary: true };
  }
  const localPath = path.resolve(link.replace(/^~(?=$|[\\/])/, os.homedir()));
  if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
    return { file: localPath, temporary: false };
  }
  // electron-builder 也接受 Base64 编码的证书（常带换行/空白）。
  const compact = link.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/]+=*$/.test(compact) && compact.length > 64) {
    const buffer = Buffer.from(compact, 'base64');
    // PKCS#12 DER 以 ASN.1 SEQUENCE 标签 0x30 开头，用它排除误判的普通字符串。
    if (buffer.length > 0 && buffer[0] === 0x30) {
      const file = `${tempPrefix}.pfx`;
      fs.writeFileSync(file, buffer);
      return { file, temporary: true };
    }
  }
  fail('WINDOWS_CSC_LINK / CSC_LINK 不是有效的证书路径、URL 或 Base64 编码的 .pfx');
}

function runPowerShell(script, extraEnv) {
  // 父进程（如 pwsh 7 / CI）的 PSModulePath 可能指向 PowerShell 7 的模块目录，
  // Windows PowerShell 5.1 继承后会无法加载 Microsoft.PowerShell.Security（ConvertTo-SecureString
  // / Import-PfxCertificate 报 CouldNotAutoloadMatchingModule）。移除该变量让 powershell.exe
  // 使用系统默认模块路径。
  const env = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env,
    },
  );
  if (result.error) throw new Error(`调用 PowerShell 失败：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `PowerShell 执行失败：${(result.stderr || result.stdout || '').trim() || `退出码 ${result.status}`}`,
    );
  }
  return result.stdout || '';
}

function importCertificate(pfxFile, password) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$secure = if ($env:HAOYUE_CERT_PASSWORD) { ConvertTo-SecureString -String $env:HAOYUE_CERT_PASSWORD -AsPlainText -Force } else { New-Object System.Security.SecureString }',
    '$cert = Import-PfxCertificate -FilePath $env:HAOYUE_CERT_FILE -CertStoreLocation Cert:\\CurrentUser\\My -Password $secure',
    'Write-Output $cert.Thumbprint',
  ].join('; ');
  const output = runPowerShell(script, {
    HAOYUE_CERT_FILE: pfxFile,
    HAOYUE_CERT_PASSWORD: password,
  });
  const thumbprint = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[0-9A-Fa-f]{40}$/.test(line))
    .pop();
  if (!thumbprint) throw new Error('导入签名证书后未获取到证书指纹');
  return thumbprint.toUpperCase();
}

function removeCertificate(thumbprint) {
  const script =
    "Remove-Item -LiteralPath ('Cert:\\CurrentUser\\My\\' + $env:HAOYUE_CERT_THUMB) -Force -ErrorAction SilentlyContinue";
  try {
    runPowerShell(script, { HAOYUE_CERT_THUMB: thumbprint });
  } catch (error) {
    log(`清理临时证书失败（可忽略，证书仅位于当前用户存储）：${error.message}`);
  }
}

/** 准备 Windows 安装器签名；未配置证书时返回 null。 */
async function prepareWindowsSigning(env) {
  const { link, password } = signingEnv(env);
  if (!link) return null;
  const tempPrefix = path.join(
    os.tmpdir(),
    `haoyue-signing-${process.pid}-${Date.now().toString(36)}`,
  );
  const certificate = await resolveCertificateFile(link, tempPrefix);
  let thumbprint = null;
  try {
    thumbprint = importCertificate(certificate.file, password);
  } catch (error) {
    if (certificate.temporary) fs.rmSync(certificate.file, { force: true });
    throw error;
  }
  const digestAlgorithm = (env.WINDOWS_CSC_DIGEST_ALGORITHM || 'sha256').toLowerCase();
  const timestampUrl = env.WINDOWS_CSC_TIMESTAMP_URL || DEFAULT_TIMESTAMP_URL;
  const configPath = `${tempPrefix}.config.json`;
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        bundle: {
          windows: {
            certificateThumbprint: thumbprint,
            digestAlgorithm,
            timestampUrl,
          },
        },
      },
      null,
      2,
    ),
  );
  return {
    thumbprint,
    digestAlgorithm,
    timestampUrl,
    configPath,
    certificateFile: certificate.file,
    temporaryCertificate: certificate.temporary,
  };
}

function cleanupSigning(signing) {
  if (!signing) return;
  removeCertificate(signing.thumbprint);
  fs.rmSync(signing.configPath, { force: true });
  if (signing.temporaryCertificate) fs.rmSync(signing.certificateFile, { force: true });
}

async function main() {
  const args = process.argv.slice(2);
  const env = { ...process.env };
  const bundleArgs = args.length > 0 ? args : ['--bundles', 'nsis'];
  let signing = null;
  let extensionZip = null;
  try {
    if (process.platform === 'win32') {
      const cacheRoot = path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'tauri');
      fs.mkdirSync(cacheRoot, { recursive: true });
      const nsisDir = await prepareNsis(cacheRoot);
      await preparePlugin(cacheRoot);
      env.NSIS_PATH = nsisDir;
      const staging = prepareSlimRuntime();
      extensionZip = buildCudaExtension(staging.cudaDir, readAppVersion());
      signing = await prepareWindowsSigning(env);
      if (signing) {
        log(`启用安装器签名：证书指纹 ${signing.thumbprint}，摘要 ${signing.digestAlgorithm}`);
        bundleArgs.push('--config', signing.configPath);
      }
    }
    // 直接用 node 运行 @tauri-apps/cli 的 JS 入口，避免 Windows 上 spawn .cmd 的 EINVAL 限制。
    const tauriCli = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
    const status = run(process.execPath, [tauriCli, 'build', ...bundleArgs], { cwd: root, env });
    if (status === 0 && process.platform === 'win32') {
      const installer = findBuiltInstaller();
      if (installer) {
        log(`安装器体积：${(fs.statSync(installer).size / 1024 / 1024).toFixed(2)} MiB（${path.relative(root, installer)}）`);
      }
      if (extensionZip && fs.existsSync(extensionZip)) {
        log(`CUDA12 扩展包体积：${(fs.statSync(extensionZip).size / 1024 / 1024).toFixed(1)} MiB`);
      }
    }
    process.exitCode = status ?? 1;
  } finally {
    cleanupSigning(signing);
  }
}

main().catch((error) => fail(error.stack || String(error)));