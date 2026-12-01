import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, type PluginOption } from "vite";


// Enter 平台约定：`pnpm dev` 启动 Vite 开发服务器（端口 8080），预览与可视化编辑依赖它。
// 两个入口：主应用 index.html 与手机上传页 mobile.html（局域网通道需要本机服务在构建产物里注入 token）。
// 开发服务器提供 /api/lan-base：页面在 localhost 打开时，云端二维码需改用局域网地址，
// 手机（微信扫码）才能访问 mobile.html；逻辑与 server.mjs 的 localAddress/publicBase 保持一致。
function lanAddress(): string | null {
  const interfaces = os.networkInterfaces();
  const isUsable = (item: os.NetworkInterfaceInfo | undefined) =>
    !!item && item.family === "IPv4" && !item.internal;
  const wifi = (interfaces.en0 || []).find(isUsable);
  if (wifi) return wifi.address;
  const candidates = Object.entries(interfaces)
    .filter(([name]) => !/^(lo|utun|awdl|llw|bridge|gif|stf)/i.test(name))
    .flatMap(([, addresses]) => addresses || [])
    .filter(isUsable);
  const privateAddress = candidates.find((item) =>
    /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item!.address),
  );
  return (privateAddress || candidates[0])?.address || null;
}

// 平台配置器只接受「插件调用」形式的条目，所以这里用工厂函数返回插件对象。
function lanBasePlugin(): PluginOption {
  return {
    name: "scribe-lan-base",
    configureServer(server) {
      server.middlewares.use("/api/lan-base", (req, res) => {
        const port = (req.headers.host || "").split(":")[1] || "8080";
        const address = lanAddress();
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify({ base: address ? `http://${address}:${port}` : null }));
      });
    },
  };
}

// pdf.js 读 PDF 时按需取字体、CMap（中日韩文字）与扫描件解码器（JBIG2/JPX 的 wasm）。
// 开发时直接从 node_modules 提供 /pdfjs/*，构建时原样复制进 dist/pdfjs/。
const PDFJS_ROOT = path.resolve(__dirname, "node_modules/pdfjs-dist");
const PDFJS_DIRS = ["cmaps", "standard_fonts", "wasm", "iccs"];
function pdfjsAssetsPlugin(): PluginOption {
  return {
    name: "scribe-pdfjs-assets",
    configureServer(server) {
      server.middlewares.use("/pdfjs", (req, res, next) => {
        const relative = decodeURIComponent((req.url || "").split("?")[0]).replace(/^\/+/, "");
        const file = path.resolve(PDFJS_ROOT, relative);
        if (!PDFJS_DIRS.includes(relative.split("/")[0]) || !file.startsWith(PDFJS_ROOT) || !fs.existsSync(file)) return next();
        res.setHeader("Cache-Control", "public, max-age=86400");
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const dir of PDFJS_DIRS) {
        for (const name of fs.readdirSync(path.join(PDFJS_ROOT, dir))) {
          const source = path.join(PDFJS_ROOT, dir, name);
          if (fs.statSync(source).isFile()) this.emitFile({ type: "asset", fileName: `pdfjs/${dir}/${name}`, source: fs.readFileSync(source) });
        }
      }
    },
  };
}

const OCR_ASSETS = new Map([
  ["worker.min.js", "tesseract.js/dist/worker.min.js"],
  ["tesseract-core-lstm.wasm.js", "tesseract.js-core/tesseract-core-lstm.wasm.js"],
  ["eng.traineddata.gz", "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"],
  ["LICENSE", "tesseract.js/LICENSE.md"],
]);
function ocrAssetsPlugin(): PluginOption {
  const source = (name: string) => path.join(__dirname, "node_modules", name);
  return {
    name: "scribe-ocr-assets",
    configureServer(server) {
      server.middlewares.use("/ocr", (req, res, next) => {
        const name = (req.url || "").split("?")[0].slice(1);
        const file = OCR_ASSETS.get(name);
        if (!file) return next();
        res.setHeader("Content-Type", name.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        fs.createReadStream(source(file)).pipe(res);
      });
    },
    generateBundle() {
      for (const [name, file] of OCR_ASSETS) {
        this.emitFile({type:"asset",fileName:"ocr/"+name,source:fs.readFileSync(source(file))});
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const plugins: PluginOption[] = [pdfjsAssetsPlugin(),ocrAssetsPlugin()];
  if (mode === "development") {
    plugins.push(lanBasePlugin());
  }
  return {
    server: {
      host: "::",
      port: 8080,
    },
    plugins: plugins.filter(Boolean) as PluginOption[],
    base: "/",
    build: {
      outDir: "dist",
      emptyOutDir: true,
      rollupOptions: {
        input: {
          main: path.resolve(__dirname, "index.html"),
          mobile: path.resolve(__dirname, "mobile.html"),
          admin: path.resolve(__dirname, "admin.html"),
        },
      },
    },
  };
});
