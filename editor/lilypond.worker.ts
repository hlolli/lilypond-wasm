/// <reference lib="webworker" />

import {
  guileVersion,
  lilypondVersion,
  runtimeEnvironment,
  runtimeMountOrder,
  runtimeRequirements,
} from "@hlolli/lilypond-wasm";
import { Volume, createFsFromVolume } from "@napi-rs/wasm-runtime/fs";
import { WASI } from "@tybys/wasm-util";

type RuntimeFile = {
  guestPath: string;
  offset: number;
  length: number;
};

type RuntimeFilesManifest = {
  schemaVersion: 1;
  compression: "gzip";
  uncompressedBytes: number;
  files: RuntimeFile[];
};

type RenderRequest = {
  type: "render" | "musicxml";
  requestId: number;
  source: string;
  exportMusicXML?: boolean;
  inputPath?: string[];
  workspaceRoot?: FileSystemDirectoryHandle;
  openBuffers?: Array<{
    path: string[];
    content: string;
  }>;
};

const worker = self as unknown as DedicatedWorkerGlobalScope;
const lilypondWasmUrl = new URL("./dist/lilypond.wasm", worker.location.href);
const textEncoder = new TextEncoder();
const workspaceFileLimit = 2_500;
const workspaceByteLimit = 128 * 1024 * 1024;
const workspaceDirectoryLimit = 5_000;
const workspaceDepthLimit = 64;
const ignoredWorkspaceDirectories = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
]);

type WorkspaceCopyTotals = {
  files: number;
  bytes: number;
  directories: number;
  fileSizes: Map<string, number>;
};

function postProgress(requestId: number, message: string) {
  worker.postMessage({
    type: "progress",
    requestId,
    message,
  });
}

function postDiagnostic(
  requestId: number,
  level: "info" | "warning" | "error",
  channel: "stdout" | "stderr" | "host",
  message: string,
) {
  if (!message.trim()) {
    return;
  }
  worker.postMessage({
    type: "diagnostic",
    requestId,
    level,
    channel,
    message,
  });
}

async function fetchChecked(url: URL) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load ${url.pathname}: HTTP ${response.status}`);
  }
  return response;
}

async function loadRuntimeFiles(requestId: number) {
  const runtimeRoot = new URL("./runtime/", worker.location.href);
  const manifestUrl = new URL("runtime-files.json", runtimeRoot);
  const packUrl = new URL("runtime-files.pack.gz", runtimeRoot);

  postProgress(requestId, "Loading the local run-time pack");
  const [manifestResponse, packResponse] = await Promise.all([
    fetchChecked(manifestUrl),
    fetchChecked(packUrl),
  ]);
  const manifest =
    await manifestResponse.json() as RuntimeFilesManifest;

  if (
    manifest.schemaVersion !== 1 ||
    manifest.compression !== "gzip" ||
    !Array.isArray(manifest.files)
  ) {
    throw new Error("The run-time file manifest has an unknown format.");
  }

  if (!packResponse.body || typeof DecompressionStream === "undefined") {
    throw new Error(
      "This browser cannot unpack the LilyPond run-time data.",
    );
  }

  postProgress(requestId, "Unpacking LilyPond and Guile data");
  const decompressedStream = packResponse.body.pipeThrough(
    new DecompressionStream("gzip"),
  );
  const bytes = new Uint8Array(
    await new Response(decompressedStream).arrayBuffer(),
  );

  if (bytes.byteLength !== manifest.uncompressedBytes) {
    throw new Error(
      `The run-time pack is ${bytes.byteLength} bytes; expected ` +
        `${manifest.uncompressedBytes}.`,
    );
  }

  return { bytes, files: manifest.files };
}

function makeFileSystem(
  requestId: number,
  runtimeBytes: Uint8Array,
  runtimeFiles: RuntimeFile[],
) {
  const volume = new Volume();
  const fs = createFsFromVolume(volume);

  for (const directory of [
    "/work/cache/fontconfig",
    "/work/home",
    "/work/tmp",
    "/workspace",
    "/render-output",
    ...runtimeMountOrder,
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  postProgress(
    requestId,
    `Mounting ${runtimeFiles.length} run-time files`,
  );

  for (const file of runtimeFiles) {
    const end = file.offset + file.length;
    if (
      file.offset < 0 ||
      file.length < 0 ||
      end > runtimeBytes.byteLength
    ) {
      throw new Error(`The run-time entry ${file.guestPath} is out of range.`);
    }

    const separator = file.guestPath.lastIndexOf("/");
    const parent = file.guestPath.slice(0, separator) || "/";
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      file.guestPath,
      runtimeBytes.subarray(file.offset, end),
    );
  }

  return fs;
}

function safeWorkspacePath(path: string[]) {
  if (
    path.length === 0 ||
    path.some((part) =>
      !part ||
      part === "." ||
      part === ".." ||
      part.includes("/")
    )
  ) {
    throw new Error("The selected file has an invalid workspace path.");
  }
  return `/workspace/${path.join("/")}`;
}

function accountWorkspaceFile(
  totals: WorkspaceCopyTotals,
  guestPath: string,
  size: number,
) {
  const oldSize = totals.fileSizes.get(guestPath);
  if (oldSize === undefined) {
    totals.files += 1;
    totals.bytes += size;
  } else {
    totals.bytes += size - oldSize;
  }
  totals.fileSizes.set(guestPath, size);

  if (
    totals.files > workspaceFileLimit ||
    totals.bytes > workspaceByteLimit
  ) {
    throw new Error(
      `The workspace render copy exceeds ${workspaceFileLimit} files or ` +
        `${workspaceByteLimit / 1024 / 1024} MiB. Choose a smaller project folder.`,
    );
  }
}

async function mirrorDirectory(
  fileSystems: Array<ReturnType<typeof makeFileSystem>>,
  directory: FileSystemDirectoryHandle,
  guestRoot: string,
  totals: WorkspaceCopyTotals,
  depth: number,
) {
  if (depth > workspaceDepthLimit) {
    throw new Error(
      `The workspace render copy exceeds ${workspaceDepthLimit} folder levels.`,
    );
  }

  for await (const [name, handle] of directory.entries()) {
    if (
      !name ||
      name === "." ||
      name === ".." ||
      name.includes("/")
    ) {
      throw new Error("The workspace contains an invalid file name.");
    }

    const guestPath = `${guestRoot}/${name}`;
    if (handle.kind === "directory") {
      if (ignoredWorkspaceDirectories.has(name)) {
        continue;
      }
      totals.directories += 1;
      if (totals.directories > workspaceDirectoryLimit) {
        throw new Error(
          `The workspace render copy exceeds ${workspaceDirectoryLimit} folders.`,
        );
      }
      for (const fs of fileSystems) {
        fs.mkdirSync(guestPath, { recursive: true });
      }
      await mirrorDirectory(fileSystems, handle, guestPath, totals, depth + 1);
      continue;
    }

    const file = await handle.getFile();
    accountWorkspaceFile(totals, guestPath, file.size);

    const content = new Uint8Array(await file.arrayBuffer());
    for (const fs of fileSystems) {
      fs.writeFileSync(guestPath, content);
    }
  }
}

async function mountRenderInput(
  request: RenderRequest,
  fileSystems: Array<ReturnType<typeof makeFileSystem>>,
) {
  if (!request.workspaceRoot || !request.inputPath) {
    const inputPath = "/work/main.ly";
    const source = textEncoder.encode(request.source);
    if (source.byteLength > workspaceByteLimit) {
      throw new Error(
        `The scratchpad source exceeds ${workspaceByteLimit / 1024 / 1024} MiB.`,
      );
    }
    for (const fs of fileSystems) {
      fs.writeFileSync(inputPath, source);
    }
    return inputPath;
  }

  postProgress(request.requestId, "Copying the local workspace for rendering");
  const totals: WorkspaceCopyTotals = {
    files: 0,
    bytes: 0,
    directories: 1,
    fileSizes: new Map(),
  };
  await mirrorDirectory(
    fileSystems,
    request.workspaceRoot,
    "/workspace",
    totals,
    0,
  );

  function writeBuffer(guestPath: string, source: string) {
    const separator = guestPath.lastIndexOf("/");
    const content = textEncoder.encode(source);
    accountWorkspaceFile(totals, guestPath, content.byteLength);
    for (const fs of fileSystems) {
      fs.mkdirSync(guestPath.slice(0, separator), { recursive: true });
      fs.writeFileSync(guestPath, content);
    }
  }

  const inputPath = safeWorkspacePath(request.inputPath);
  for (const buffer of request.openBuffers ?? []) {
    const guestPath = safeWorkspacePath(buffer.path);
    if (guestPath !== inputPath) {
      writeBuffer(guestPath, buffer.content);
    }
  }
  writeBuffer(inputPath, request.source);
  return inputPath;
}

function outputOrder(left: string, right: string) {
  const pageNumber = (name: string) => {
    const match = name.match(/^score(?:-(\d+))?\.svg$/);
    return match?.[1] ? Number(match[1]) : 1;
  };
  return pageNumber(left) - pageNumber(right);
}

async function render(request: RenderRequest) {
  const startedAt = performance.now();
  const { requestId } = request;

  try {
    let { bytes, files } = await loadRuntimeFiles(requestId);
    const engrave = request.type === "render";
    const exportMusicXML = request.type === "musicxml" || request.exportMusicXML;
    const renderBoth = engrave && exportMusicXML;
    const fs = makeFileSystem(requestId, bytes, files);
    const musicxmlFs = renderBoth ? makeFileSystem(requestId, bytes, files) : fs;
    bytes = new Uint8Array();
    files = [];
    const inputPath = await mountRenderInput(request, renderBoth ? [fs, musicxmlFs] : [fs]);
    const inputDirectory =
      inputPath.slice(0, inputPath.lastIndexOf("/")) || "/work";

    postProgress(requestId, "Compiling the WebAssembly module");
    const wasmResponse = await fetchChecked(lilypondWasmUrl);
    const module = await WebAssembly.compileStreaming(wasmResponse);

    async function runCompiler(
      fs: ReturnType<typeof makeFileSystem>,
      message: string,
      settings?: string,
    ) {
      const wasi = new WASI({
        version: "preview1",
        args: [
          runtimeRequirements.argv0,
          "-dbackend=svg",
          "-djob-count=1",
          "-dpoint-and-click=#f",
          "-drandom-seed=1",
          ...(settings ? [`-dinclude-settings=${settings}`] : []),
          "--formats=svg",
          "-I",
          inputDirectory,
          "-o",
          "/render-output/score",
          inputPath,
        ],
        env: { ...runtimeEnvironment },
        preopens: {
          "/work": "/work",
          "/workspace": "/workspace",
          "/render-output": "/render-output",
          "/lilypond": "/lilypond",
          "/guile-ccache": "/guile-ccache",
          "/lilypond-lib": "/lilypond-lib",
        },
        fs,
        returnOnExit: true,
        print: (text) => {
          postDiagnostic(requestId, "info", "stdout", text);
        },
        printErr: (text) => {
          const level = /\b(?:error|fatal)\b/i.test(text)
            ? "error"
            : /\bwarning\b/i.test(text)
              ? "warning"
              : "info";
          postDiagnostic(requestId, level, "stderr", text);
        },
      });
      const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
      postProgress(requestId, message);
      return wasi.start(instance);
    }

    // Browser WASI can hang in page layout after exporting MusicXML in-process.
    // Separate the passes while reading the selected source and its includes once.
    let exitCode: number | undefined;
    if (engrave) {
      const settings = renderBoth ? "/work/engraving-only.ily" : undefined;
      if (settings) {
        fs.writeFileSync(settings, "#(ly:parser-define! 'wmx:disabled #t)");
      }
      exitCode = await runCompiler(fs, "Engraving the score", settings);
      if (renderBoth && exitCode !== 0) {
        throw new Error(`Engraving failed (LilyPond exit ${exitCode}). See the compiler diagnostics.`);
      }
    }
    if (exportMusicXML) {
      exitCode = await runCompiler(musicxmlFs, "Exporting MusicXML", "musicxml-only.ily");
      if (exitCode !== 0) {
        throw new Error(`MusicXML export failed (LilyPond exit ${exitCode}). See the compiler diagnostics.`);
      }
    }
    const outputEntries = fs.readdirSync("/render-output") as string[];
    const outputFiles = engrave
      ? outputEntries.filter((name) => /^score(?:-\d+)?\.svg$/.test(name)).sort(outputOrder)
      : [];
    const musicxmlFiles = musicxmlFs.readdirSync("/render-output")
      .filter((name) => /^score(?:-\d+)?\.musicxml$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    if (engrave && outputFiles.length === 0) {
      throw new Error(
        `LilyPond exited with code ${exitCode ?? "unknown"} and wrote no SVG.`,
      );
    }
    if (exportMusicXML && musicxmlFiles.length === 0) {
      throw new Error("LilyPond wrote no MusicXML score.");
    }

    const svgs = outputFiles.map((name) =>
      String(fs.readFileSync(`/render-output/${name}`, "utf8"))
    );
    const scores = outputEntries
      .filter((name) => name.endsWith(".sco"))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => {
        const timelineName =
          `${name.slice(0, -".sco".length)}.lpcs.timeline.json`;
        return {
          name,
          source: String(
            fs.readFileSync(`/render-output/${name}`, "utf8"),
          ),
          timelineSource: outputEntries.includes(timelineName)
            ? String(
                fs.readFileSync(
                  `/render-output/${timelineName}`,
                  "utf8",
                ),
              )
            : null,
        };
      });

    worker.postMessage({
      type: "result",
      requestId,
      exitCode,
      durationMs: performance.now() - startedAt,
      files: outputFiles,
      svgs,
      scores,
      musicxml: musicxmlFiles.map((name) => ({
        name,
        source: String(musicxmlFs.readFileSync(`/render-output/${name}`, "utf8")),
      })),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    worker.postMessage({
      type: "error",
      requestId,
      message,
    });
  }
}

worker.addEventListener("message", (event: MessageEvent<RenderRequest>) => {
  if (event.data?.type === "render" || event.data?.type === "musicxml") {
    void render(event.data);
  }
});

worker.postMessage({
  type: "ready",
  lilypondVersion,
  guileVersion,
  wasi: `WASI ${runtimeRequirements.wasi}`,
});
