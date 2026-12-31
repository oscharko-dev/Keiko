import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { URL } from "node:url";
import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { parseGatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import { expect } from "@playwright/test";
import { openChatComposer } from "../../../../tests/e2e/support/chat-composer.ts";
import { startInstalledDesktop, startModel } from "../desktop/installed-desktop.mjs";
import {
  check,
  failureCode,
  mustReject,
  settleCaseCleanup,
  withCaseCleanup,
} from "../desktop/proof.mjs";
import { requireOfflineExport } from "../desktop/custody.mjs";
import { projectPrivateIncident } from "../desktop/support.mjs";
import { originals } from "./documents.mjs";
import { logRows } from "./draft-evidence.mjs";
import { activate, activeSession, openChat } from "./session.mjs";

export async function stagePicker(chat, files) {
  const [chooser] = await Promise.all([
    chat.page.waitForEvent("filechooser"),
    chat.region.getByRole("button", { name: "Attach file", exact: true }).click(),
  ]);
  await chooser.setFiles(files);
}

export async function stageDrop(chat, files) {
  const transfer = await chat.page.evaluateHandle(
    (rows) => {
      const data = new globalThis.DataTransfer();
      for (const row of rows) {
        const bytes = Uint8Array.fromBase64(row.encoded);
        data.items.add(new globalThis.File([bytes], row.name, { type: row.mimeType }));
      }
      return data;
    },
    files.map(({ buffer, name, mimeType }) => ({
      encoded: buffer.toString("base64"),
      name,
      mimeType,
    })),
  );
  try {
    await chat.composer.dispatchEvent("dragenter", { dataTransfer: transfer });
    const target = chat.region.locator(".attach-drop-zone");
    await expect(target).toHaveAttribute("data-active", "true");
    await expect(target).toBeVisible();
    await target.dispatchEvent("dragover", { dataTransfer: transfer });
    await expect(target).toHaveAttribute("data-dragover", "true");
    await target.dispatchEvent("drop", { dataTransfer: transfer });
    await expect(target).toHaveAttribute("data-active", "false");
  } finally {
    await transfer.dispose();
  }
}

export function requireReferences(answer, rows) {
  check(
    rows.length > 0 && rows.every(({ witness }) => answer.includes(witness)),
    "missing-document-fact",
  );
}

function assertWire(documents, rows) {
  check(Array.isArray(documents) && documents.length === rows.length, "document-wire-count");
  for (const [index, { witness, file }] of rows.entries()) {
    const sent = documents[index];
    check(
      sent.displayName === file.name && sent.text.includes(witness),
      "document-wire-" + file.name.split(".").at(-1),
    );
  }
}

async function answerFromFiles(session, method, rows) {
  const chat = await openChat(
    session,
    method === stagePicker ? "Inventory selection" : "Inventory drop",
  );
  return withCaseCleanup(observeDocumentAnswer(chat, method, rows), () => chat.page.close());
}

async function observeDocumentAnswer(chat, method, rows) {
  await method(
    chat,
    rows.map((row) => row.file),
  );
  for (const { file } of rows)
    await expect(chat.region.getByText(file.name, { exact: true }).first()).toBeVisible();
  await chat.composer.fill(
    "List all shipment references from the attached inventory documents, exactly as written. Include one per file, with no commentary.",
  );
  const [request] = await Promise.all([
    chat.page.waitForRequest(
      (item) => item.method() === "POST" && item.url().endsWith("/api/desktop/chat/stream"),
    ),
    chat.send.click(),
  ]);
  assertWire(request.postDataJSON().documentContext, rows);
  await expect
    .poll(
      async () => (await chat.messages()).filter((m) => m.role === "assistant" && m.content).length,
      { timeout: 30000 },
    )
    .toBe(1);
  const [answer] = (await chat.messages()).filter((m) => m.role === "assistant");
  const rendered = chat.region.locator('[data-role="assistant"]');
  await expect(rendered).toHaveCount(1);
  for (const { file, witness } of rows) {
    check(answer.content.includes(witness), "document-answer-" + file.name.split(".").at(-1));
  }
  await expect(async () => requireReferences(await rendered.innerText(), rows)).toPass({
    timeout: 5000,
  });
  await chat.page.reload();
  await expect(rendered).toBeVisible();
  await expect(async () => requireReferences(await rendered.innerText(), rows)).toPass({
    timeout: 5000,
  });
  return answer.content;
}

// Removing a real source while keeping the question constant must make the original assertion
// fail. The reduced set still has to succeed, so model and transport errors cannot pass a control.
export async function documentRoundTrip(session, method) {
  const rows = originals();
  const reduced = rows.slice(1);
  const control = await answerFromFiles(session, method, reduced);
  await mustReject("missing-document-fact", () => requireReferences(control, rows));
  await answerFromFiles(session, method, rows);
}

export async function attachments(options) {
  const session = await activeSession(options);
  return withCaseCleanup(verifyAttachmentMethods(session), () => session.stop());
}

async function verifyAttachmentMethods(session) {
  for (const method of [stagePicker, stageDrop]) await documentRoundTrip(session, method);
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}

const DICTATION_MODEL = "keiko-release-lab-stt";
const DICTATION_ROUTE = "/api/voice/transcribe";
const CLIENT_DIAGNOSTIC_ROUTE = "/api/diagnostics/client";
const CORRELATION_HEADER = "x-keiko-correlation-id";
const NORMALIZATION_FAILED = "Dictation audio normalization failed.";
const PROVIDER_ERROR_CANARY = "dictation-private-provider-body-z7n4ck";
const BROKEN_CAPTURE_CANARY = "dictation-private-broken-capture-f3pb9k";
const FIXTURE_PROVIDER_KEY = "release-lab-stt-fixture";
const SYNTHETIC_DRAFT = "Existing fixture draft.";
const SYNTHETIC_TRANSCRIPT = "Synthetic orchard inventory.";
const FIXTURE_VOICE = "release-lab-neutral-voice";
const FIXTURE_SPEECH_AUDIO = Buffer.alloc(4_800).fill(
  Buffer.from([0xee, 0x02, 0xc0, 0xfc, 0x00, 0x00, 0x40, 0x03]),
);

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function waveChunk(bytes, tag) {
  let head = 12;
  while (head + 8 <= bytes.length) {
    const length = bytes.readUInt32LE(head + 4);
    const end = head + 8 + length;
    check(end <= bytes.length, "dictation-wav-chunk-length");
    if (bytes.toString("ascii", head, head + 4) === tag) return bytes.subarray(head + 8, end);
    head = end + (length % 2);
  }
  check(false, "dictation-wav-chunk-missing");
}

function assertPcm16Format(format) {
  check(
    format.length >= 16 &&
      format.readUInt16LE(0) === 1 &&
      format.readUInt16LE(2) === 1 &&
      format.readUInt32LE(4) === 16_000 &&
      format.readUInt32LE(8) === 32_000 &&
      format.readUInt16LE(12) === 2 &&
      format.readUInt16LE(14) === 16,
    "dictation-pcm16-format",
  );
}

function assertPcm16Wave(bytes) {
  check(
    bytes.length > 44 &&
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.toString("ascii", 8, 12) === "WAVE",
    "dictation-wav-container",
  );
  assertPcm16Format(waveChunk(bytes, "fmt "));
  assertSignal(waveChunk(bytes, "data"));
}

function assertSignal(samples) {
  check(samples.length > 0 && samples.length % 2 === 0, "dictation-pcm16-data-length");
  let positive = false;
  let negative = false;
  for (let offset = 0; offset < samples.length && !(positive && negative); offset += 2) {
    const sample = samples.readInt16LE(offset);
    positive ||= sample > 0;
    negative ||= sample < 0;
  }
  check(positive && negative, "dictation-pcm16-signal-missing");
}

async function observeProviderAudio(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    check(size <= 4_004_096, "dictation-fixture-multipart-limit");
    chunks.push(chunk);
  }
  const mimeType = request.headers["content-type"];
  check(
    typeof mimeType === "string" && mimeType.startsWith("multipart/form-data;"),
    "dictation-provider-multipart",
  );
  const form = await new globalThis.Response(Buffer.concat(chunks), {
    headers: { "content-type": mimeType },
  }).formData();
  const file = form.get("file");
  check(
    file instanceof globalThis.File && file.name === "audio.wav" && file.type === "audio/wav",
    "dictation-provider-wav-part",
  );
  check(form.get("model") === DICTATION_MODEL, "dictation-provider-model");
  const bytes = Buffer.from(await file.arrayBuffer());
  assertPcm16Wave(bytes);
  return { bytes: bytes.length, digest: digest(bytes) };
}

async function serveDictation(state, request, response) {
  if (request.method !== "POST" || request.url !== "/v1/audio/transcriptions") {
    response.writeHead(404).end();
    return;
  }
  const call = { status: state.status };
  state.calls.push(call);
  try {
    check(
      request.headers.authorization === "Bearer " + FIXTURE_PROVIDER_KEY,
      "dictation-provider-auth",
    );
    Object.assign(call, await observeProviderAudio(request));
    response.writeHead(call.status, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        call.status === 200
          ? { text: state.transcript }
          : { error: { message: PROVIDER_ERROR_CANARY } },
      ),
    );
  } catch (error) {
    call.failure = failureCode(error);
    response.writeHead(400).end();
  }
}

async function observeSpeechInput(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= 32_768, "speech-fixture-input-size");
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  check(
    request.headers.authorization === "Bearer " + FIXTURE_PROVIDER_KEY &&
      payload.model === DICTATION_MODEL &&
      payload.voice === FIXTURE_VOICE &&
      payload.response_format === "pcm" &&
      typeof payload.input === "string" &&
      payload.input.length > 0,
    "speech-fixture-provider-request",
  );
  return payload.input;
}

async function serveSpeechFixture(speech, request, response) {
  try {
    speech.push({ input: await observeSpeechInput(request) });
    response.writeHead(200, {
      "content-type": "audio/pcm",
      "content-length": FIXTURE_SPEECH_AUDIO.length,
    });
    response.end(FIXTURE_SPEECH_AUDIO);
  } catch (error) {
    speech.push({ failure: failureCode(error) });
    response.writeHead(400).end();
  }
}

async function startLoopbackStt(speech) {
  const state = { status: 200, calls: [], transcript: SYNTHETIC_TRANSCRIPT };
  const server = createServer((request, response) => {
    if (speech && request.method === "POST" && request.url === "/v1/audio/speech")
      void serveSpeechFixture(speech, request, response);
    else void serveDictation(state, request, response);
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return {
    state,
    endpoint: `http://127.0.0.1:${String(server.address().port)}/v1`,
    async stop() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function dictationConfig(root, chatConfig, stt, synthesis = false) {
  const config = JSON.parse(readFileSync(chatConfig, "utf8"));
  const [chat] = config.providers;
  const chatFixtureKey = chat.apiKey;
  check(
    config.providers.length === 1 && typeof chatFixtureKey === "string",
    "dictation-chat-fixture-profile",
  );
  delete chat.apiKey;
  config.providers.push({
    modelId: DICTATION_MODEL,
    baseUrl: stt.endpoint,
    ...(synthesis && { voiceProfiles: [{ persona: "female", voiceId: FIXTURE_VOICE }] }),
  });
  config.capabilities.push({
    id: DICTATION_MODEL,
    kind: "voice",
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    supportsSpeechInput: true,
    ...(synthesis && { supportsSpeechOutput: true }),
    voiceProviderLocality: "local-only",
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "Synthetic audio transcription fixture.",
    preferredUseCases: ["Installed dictation qualification"],
    knownLimitations: ["The loopback service returns a fixed transcript."],
  });
  const chatKeyName =
    "KEIKO_MODEL_" + chat.modelId.replace(/[^A-Z0-9]/giu, "_").toUpperCase() + "_API_KEY";
  const env = {
    [chatKeyName]: chatFixtureKey,
    KEIKO_MODEL_KEIKO_RELEASE_LAB_STT_API_KEY: FIXTURE_PROVIDER_KEY,
  };
  if (synthesis) verifySpeechPreparationProfile(config, env);
  const path = join(root, "dictation-config.json");
  writeFileSync(path, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  return { path, chatModel: chat.modelId, env };
}

function verifySpeechPreparationProfile(config, env) {
  const parsed = parseGatewayConfig(config, env);
  const voice = parsed.capabilities?.find(({ id }) => id === DICTATION_MODEL);
  check(
    voice?.supportsSpeechOutput === true &&
      voice.supportedVoicePersonas?.length === 1 &&
      voice.supportedVoicePersonas[0] === "female",
    "speech-preparation-derived-voice",
  );
  const invalid = {
    ...config,
    capabilities: config.capabilities.map((capability) =>
      capability.id === DICTATION_MODEL
        ? { ...capability, supportedVoicePersonas: ["female"] }
        : capability,
    ),
  };
  expect(() => parseGatewayConfig(invalid, env)).toThrow(
    /supportedVoicePersonas is not a recognised capability field/u,
  );
}

// Reuse the composer smoke's microphone seam. Feed an oscillator only to a virtual MediaStream
// destination. Chromium's MediaRecorder and decoder remain native. No physical input or playback.
function syntheticMicrophone({ origin, damagedBytes }) {
  if (globalThis.location.origin !== origin) return;
  const fixture = { damage: false, last: undefined };
  globalThis.__keikoLabDictation = fixture;
  globalThis.navigator.mediaDevices.getUserMedia = async () => {
    const audio = new globalThis.AudioContext({ sampleRate: 48_000 });
    const destination = audio.createMediaStreamDestination();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.frequency.value = 440;
    gain.gain.value = 0.25;
    oscillator.connect(gain).connect(destination);
    oscillator.start();
    await audio.resume();
    fixture.last = { audio, stream: destination.stream, nativeWebm: false, replacedChunks: 0 };
    return destination.stream;
  };
  const NativeRecorder = globalThis.MediaRecorder;
  globalThis.MediaRecorder = class extends NativeRecorder {
    constructor(...args) {
      super(...args);
      const capture = fixture.last;
      const damage = fixture.damage;
      this.addEventListener("dataavailable", (event) => {
        const native = event.data;
        if (native.size === 0) return;
        void native
          .slice(0, 4)
          .arrayBuffer()
          .then((head) => {
            const bytes = new Uint8Array(head);
            capture.nativeWebm ||=
              native.type.startsWith("audio/webm") && bytes.join(",") === "26,69,223,163";
          });
        if (damage) {
          Object.defineProperty(event, "data", {
            value: new globalThis.Blob([damagedBytes], { type: native.type }),
          });
          capture.replacedChunks++;
        }
      });
    }
  };
}

export async function speechPreparationFixture(root, chatConfig) {
  const speech = [];
  const provider = await startLoopbackStt(speech);
  try {
    return {
      ...dictationConfig(root, chatConfig, provider, true),
      ordinaryTranscript: SYNTHETIC_TRANSCRIPT,
      audio: FIXTURE_SPEECH_AUDIO,
      speech,
      transcriptions: provider.state.calls,
      stop: provider.stop,
      setTranscript(transcript) {
        provider.state.transcript = transcript;
      },
      async microphone(context, origin) {
        await context.addInitScript(syntheticMicrophone, { origin });
      },
    };
  } catch (error) {
    await provider.stop();
    throw error;
  }
}

async function completeRecording(page, damage) {
  await page.evaluate((broken) => {
    globalThis.__keikoLabDictation.last = undefined;
    globalThis.__keikoLabDictation.damage = broken;
  }, damage);
  await page.getByRole("button", { name: "Dictate a message", exact: true }).click();
  const stop = page.getByRole("button", { name: "Stop dictation", exact: true });
  await expect(stop).toBeVisible();
  await expect(dictationAlert(page)).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => globalThis.__keikoLabDictation.last?.nativeWebm))
    .toBe(true);
  await stop.click();
}

async function verifyMicrophoneReleased(page, damaged) {
  const result = await page.evaluate(async () => {
    const { audio, nativeWebm, replacedChunks, stream } = globalThis.__keikoLabDictation.last;
    const released = stream.getTracks().every((track) => track.readyState === "ended");
    await audio.close();
    return { released, nativeWebm, replacedChunks };
  });
  check(result.released && result.nativeWebm, "dictation-native-track-release");
  check(
    damaged ? result.replacedChunks > 0 : result.replacedChunks === 0,
    "dictation-capture-fault",
  );
}

function posted(response, route, baseURL) {
  return response.request().method() === "POST" && response.url() === new URL(route, baseURL).href;
}

function dictationAlert(page) {
  return page.getByRole("alert").filter({ hasText: /^(Recording|Transcription) failed\./u });
}

function lastProviderCall(stt, count) {
  check(stt.state.calls.length === count, "dictation-provider-call-count");
  const call = stt.state.calls.at(-1);
  check(call.failure === undefined, call.failure);
  return call;
}

async function correlated(response, requestCorrelation) {
  const id = requestCorrelation ?? (await response.headerValue(CORRELATION_HEADER));
  check(id && id !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID, "dictation-missing-correlation");
  return id;
}

async function observedRecording(page, stt, baseURL, { count, status, composer }) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => posted(response, DICTATION_ROUTE, baseURL)),
    completeRecording(page, false),
  ]);
  const call = lastProviderCall(stt, count);
  const sent = response.request().postDataJSON();
  check(
    sent?.mimeType === "audio/wav" && typeof sent.audio === "string",
    "dictation-browser-wav-mime",
  );
  const wave = Buffer.from(sent.audio, "base64");
  assertPcm16Wave(wave);
  check(call.bytes === wave.length && call.digest === digest(wave), "dictation-bff-audio-changed");
  check(response.status() === status, "dictation-bff-transcribe-status");
  await expect(composer).toHaveText(
    status === 200 ? `${SYNTHETIC_DRAFT} ${SYNTHETIC_TRANSCRIPT}` : SYNTHETIC_DRAFT,
  );
  await verifyMicrophoneReleased(page, false);
  return {
    id: await correlated(response),
    bytes: call.bytes,
    providerStatus: call.status,
    // Canary fragments are in-memory only, with the original header and an audio data fragment.
    canaries: [sent.audio.slice(0, 24), sent.audio.slice(80, 120)],
    response,
  };
}

export async function verifyDictationNormalization(page, stt, baseURL, composer) {
  await composer.fill(SYNTHETIC_DRAFT);
  const accepted = await observedRecording(page, stt, baseURL, { count: 1, status: 200, composer });
  await expect(composer).toBeFocused();
  await composer.fill(SYNTHETIC_DRAFT);
  stt.state.status = 422;
  const rejected = await observedRecording(page, stt, baseURL, { count: 2, status: 502, composer });
  await expect(dictationAlert(page).filter({ hasText: "Transcription failed." })).toBeVisible();
  check(
    !(await rejected.response.text()).includes(PROVIDER_ERROR_CANARY),
    "dictation-provider-body-in-bff",
  );
  return [accepted, rejected];
}

export async function verifyDictationRejection(page, stt, baseURL, composer) {
  let uploads = 0;
  const observe = (request) => {
    if (request.method() === "POST" && request.url() === new URL(DICTATION_ROUTE, baseURL).href)
      uploads++;
  };
  page.on("request", observe);
  try {
    const [diagnostic] = await Promise.all([
      page.waitForResponse(
        (response) =>
          posted(response, CLIENT_DIAGNOSTIC_ROUTE, baseURL) &&
          response.request().postDataJSON()?.message === NORMALIZATION_FAILED,
      ),
      completeRecording(page, true),
    ]);
    await expect(dictationAlert(page).filter({ hasText: "Recording failed." })).toBeVisible();
    await expect(composer).toHaveText(SYNTHETIC_DRAFT);
    await verifyMicrophoneReleased(page, true);
    check(uploads === 0, "dictation-invalid-audio-uploaded");
    lastProviderCall(stt, 2);
    await mustReject("dictation-provider-call-count", () => lastProviderCall(stt, 3));
    const report = diagnostic.request().postDataJSON();
    check(
      diagnostic.status() === 204 && report.errorKind === "validation-failed",
      "dictation-client-diagnostic",
    );
    await composer.fill("Fixture draft still editable.");
    await expect(composer).toHaveText("Fixture draft still editable.");
    return correlated(diagnostic, report.correlationId);
  } finally {
    page.off("request", observe);
  }
}

function assertDictationMedia(dispatch, completion, bytes, providerStatus, succeeded) {
  check(
    dispatch.level === "info" &&
      dispatch.audioFormat === "wav" &&
      dispatch.audioBytes === bytes &&
      completion.httpStatus === providerStatus &&
      completion.level === (succeeded ? "info" : "warn") &&
      completion.outcome === (succeeded ? "succeeded" : "failed"),
    "dictation-activity-facts",
  );
}

function assertCompleteDictationRecord({ loss, completeness }) {
  check(
    (loss === undefined || loss === "none") &&
      (completeness === undefined || completeness === "complete"),
    "dictation-activity-incomplete",
  );
}

function assertDictationLifecycle(rows, { id, bytes, providerStatus }) {
  const related = rows.filter((row) => row.correlationId === id);
  const sent = related.findIndex((row) => row.op === "speech.stt.request.dispatch");
  const ended = related.findIndex((row) => row.op === "speech.stt.request.completed");
  check(sent >= 0 && ended > sent, "dictation-activity-order");
  const dispatch = related[sent];
  const completion = related[ended];
  const succeeded = providerStatus === 200;
  assertDictationMedia(dispatch, completion, bytes, providerStatus, succeeded);
  assertCompleteDictationRecord(dispatch);
  assertCompleteDictationRecord(completion);
  if (!succeeded)
    check(
      completion.errorKind === "unavailable" && completion.failureKind === "transport",
      "dictation-provider-failure-kind",
    );
}

function verifyDictationActivity(rows, recordings, diagnosticId, stt) {
  check(
    new Set([diagnosticId, ...recordings.map(({ id }) => id)]).size === 3,
    "dictation-activity-identity",
  );
  for (const recording of recordings) assertDictationLifecycle(rows, recording);
  const notes = rows.filter(
    (row) => row.op === "client.diagnostic" && row.correlationId === diagnosticId,
  );
  check(
    notes.length === 1 &&
      notes[0].clientNoteDigest ===
        digest(`keiko-client-diagnostic-note-v1\0${NORMALIZATION_FAILED}`) &&
      notes[0].errorKind === "validation-failed" &&
      notes[0].completeness === "complete" &&
      notes[0].loss === "none",
    "dictation-normalization-activity",
  );
  for (const op of ["speech.stt.request.dispatch", "speech.stt.request.completed"])
    check(rows.filter((row) => row.op === op).length === 2, "dictation-unexpected-dispatch");
  assertDictationBodyFree(rows, recordings, stt);
}

function assertDictationBodyFree(projected, recordings, stt) {
  const serialized = JSON.stringify(projected);
  for (const marker of [
    ...recordings.flatMap(({ canaries }) => canaries),
    SYNTHETIC_DRAFT,
    SYNTHETIC_TRANSCRIPT,
    NORMALIZATION_FAILED,
    PROVIDER_ERROR_CANARY,
    BROKEN_CAPTURE_CANARY,
    FIXTURE_PROVIDER_KEY,
    Buffer.from(BROKEN_CAPTURE_CANARY).toString("base64").slice(0, 24),
    stt.endpoint,
  ]) {
    check(marker.length > 0 && !serialized.includes(marker), "dictation-content-in-activity-log");
  }
}

function assertProjectedRecording(lines, rejected) {
  const { bytes, providerStatus } = rejected;
  const relevant = lines.filter(({ op }) =>
    ["speech.stt.request.dispatch", "speech.stt.request.completed"].includes(op),
  );
  check(
    relevant.length === 2 &&
      relevant[0].op === "speech.stt.request.dispatch" &&
      relevant[1].op === "speech.stt.request.completed",
    "dictation-projection-provider-sequence",
  );
  const [dispatched, completed] = relevant;
  assertDictationMedia(
    { ...dispatched.extra, level: dispatched.level },
    { ...completed.extra, level: completed.level },
    bytes,
    providerStatus,
    false,
  );
  check(
    completed.errorKind === "unavailable" && completed.extra?.failureKind === "transport",
    "dictation-projection-provider-failure",
  );
}

function assertProjectedNormalization(lines) {
  const notes = lines.filter(({ op }) => op === "client.diagnostic");
  check(
    notes.length === 1 &&
      notes[0].errorKind === "validation-failed" &&
      notes[0].extra?.clientNoteDigest ===
        digest(`keiko-client-diagnostic-note-v1\0${NORMALIZATION_FAILED}`),
    "dictation-projection-normalization",
  );
  check(
    !lines.some(({ op }) => op === "speech.stt.request.dispatch"),
    "dictation-projection-unexpected-dispatch",
  );
}

function incidentLines(projection) {
  const selected = projection.analysis.timelines.find(
    ({ correlationId }) => correlationId === projection.incident.correlation.rootCorrelationId,
  );
  check(selected?.lines.length > 0, "dictation-projection-unavailable");
  return selected.lines;
}

export async function verifyDictationSupport(options, stateDir, recordings, diagnosticId, stt) {
  const { artifact, root } = options;
  const project = (name, supportId) =>
    projectPrivateIncident({
      artifact,
      stateDir,
      supportId,
      cliHome: join(root, "speech-support-cli"),
      destination: join(root, name),
    });
  const rejected = recordings[1];
  const provider = project("provider-support", rejected.id);
  const normalization = project("normalization-support", diagnosticId);
  const providerLines = incidentLines(provider);
  const normalizationLines = incidentLines(normalization);
  assertProjectedRecording(providerLines, rejected);
  assertProjectedNormalization(normalizationLines);
  assertDictationBodyFree([provider, normalization], recordings, stt);
  await rejectDictationProjection(providerLines, rejected, recordings, stt);
}

export async function rejectDictationProjection(providerLines, rejected, recordings, stt) {
  await mustReject("dictation-projection-provider-sequence", () =>
    assertProjectedRecording(
      providerLines.filter(({ op }) => op !== "speech.stt.request.dispatch"),
      rejected,
    ),
  );
  await mustReject("dictation-projection-normalization", () => assertProjectedNormalization([]));
  await mustReject("dictation-content-in-activity-log", () =>
    assertDictationBodyFree({ embeddedProviderBody: PROVIDER_ERROR_CANARY }, recordings, stt),
  );
}

async function exerciseDictation(options, resources) {
  const { model, stateDir } = resources;
  const stt = (resources.stt = await startLoopbackStt());
  const { path, chatModel, env } = dictationConfig(options.root, model.configPath, stt);
  const session = (resources.session = await startInstalledDesktop({
    ...options,
    stateDir,
    configPath: path,
    env,
  }));
  const { page, baseURL } = session;
  await page.addInitScript(syntheticMicrophone, {
    origin: baseURL,
    damagedBytes: BROKEN_CAPTURE_CANARY,
  });
  await page.goto("/");
  await activate(page, chatModel, options.artifact.productVersion);
  await openChatComposer(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", options.theme ?? "light");
  const composer = page.getByRole("textbox", { name: "Chat message" }).first();
  const recordings = await verifyDictationNormalization(page, stt, baseURL, composer);
  const diagnosticId = await verifyDictationRejection(page, stt, baseURL, composer);
  await expect(() =>
    verifyDictationActivity(logRows(stateDir), recordings, diagnosticId, stt),
  ).toPass({ timeout: 5000 });
  await verifyDictationSupport(options, stateDir, recordings, diagnosticId, stt);
  return { status: "passed", negativeControl: "passed" };
}

export async function localDictation(options) {
  requireOfflineExport();
  const model = await startModel(join(options.root, "setup-model"));
  const stateDir = join(options.root, "state");
  const resources = { model, stateDir, stt: undefined, session: undefined };
  return withCaseCleanup(exerciseDictation(options, resources), () =>
    settleCaseCleanup(
      [() => resources.session?.stop(), () => resources.stt?.stop(), () => model.stop()],
      "dictation-fixture-stop",
      "Dictation fixture shutdown failed",
    ),
  );
}
