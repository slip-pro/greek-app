// Голосовая сессия Gemini Live поверх WebSocket, микрофон и воспроизведение.
// Формат сообщений сверен с документацией ai.google.dev (Live API) и с кодом
// официального SDK @google/genai 3.6.1 (как он собирает setup и realtimeInput).

const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

function toBase64(bytes) {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(s);
}
function fromBase64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
function floatToPcm16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

// Воспроизведение ответа модели: PCM 16 бит, 24 кГц, куски идут подряд без щелчков.
export class Player {
  constructor() {
    this.ctx = null; this.next = 0; this.live = new Set(); this.onIdle = null;
  }
  ensure() {
    if (!this.ctx) this.ctx = new AudioContext({ sampleRate: 24000 });
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }
  get playing() { return this.live.size > 0; }
  playPcm16(bytes, rate = 24000) {
    const ctx = this.ensure();
    const i16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
    const buf = ctx.createBuffer(1, i16.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < i16.length; i++) ch[i] = i16[i] / 0x8000;
    const src = ctx.createBufferSource();
    src.buffer = buf; src.connect(ctx.destination);
    const at = Math.max(ctx.currentTime + 0.02, this.next);
    src.start(at); this.next = at + buf.duration;
    this.live.add(src);
    src.onended = () => { this.live.delete(src); if (!this.live.size && this.onIdle) this.onIdle(); };
  }
  stop() {
    for (const s of this.live) { s.onended = null; try { s.stop(); } catch (e) {} }
    this.live.clear(); this.next = 0;
  }
}

// Микрофон: один поток на весь урок, оцифровка сразу в 16 кГц.
export class Mic {
  constructor() { this.ctx = null; this.onChunk = null; this.active = false; this.take = []; }
  async init() {
    if (this.ctx) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const code = `class Tap extends AudioWorkletProcessor{process(i){const c=i[0][0];if(c)this.port.postMessage(c.slice(0));return true}}registerProcessor('mic-tap',Tap)`;
    const url = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(this.ctx, 'mic-tap');
    this.ctx.createMediaStreamSource(stream).connect(node);
    let acc = [], n = 0;
    node.port.onmessage = (e) => {
      if (!this.active) { acc = []; n = 0; return; }
      acc.push(e.data); n += e.data.length;
      if (n >= 1600) { // около 100 мс
        const f = new Float32Array(n); let o = 0;
        for (const a of acc) { f.set(a, o); o += a.length; }
        acc = []; n = 0;
        const pcm = floatToPcm16(f);
        this.take.push(pcm);
        if (this.onChunk) this.onChunk(new Uint8Array(pcm.buffer));
      }
    };
  }
  start() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); this.take = []; this.active = true; }
  stop() { this.active = false; }
  // Последняя реплика ученика одним куском, чтобы дать послушать себя.
  lastTake() {
    const len = this.take.reduce((s, a) => s + a.length, 0);
    const all = new Int16Array(len); let o = 0;
    for (const a of this.take) { all.set(a, o); o += a.length; }
    return new Uint8Array(all.buffer);
  }
}

// Одна сессия = один этап урока. Режим «нажал и говори»: автоопределение пауз выключено.
export class GeminiLive {
  constructor({ apiKey, model, voice, systemInstruction, tools, handlers, wsUrl }) {
    Object.assign(this, { apiKey, model, voice, systemInstruction, tools, wsUrl });
    this.h = handlers || {};
    this.ws = null; this.ready = false; this.closedByUs = false;
  }
  setupMessage() {
    const setup = {
      model: `models/${this.model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
      },
      systemInstruction: { parts: [{ text: this.systemInstruction }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    };
    if (this.tools && this.tools.length) setup.tools = [{ functionDeclarations: this.tools }];
    return { setup };
  }
  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(`${this.wsUrl || WS_URL}?key=${encodeURIComponent(this.apiKey)}`);
      this.ws = ws;
      ws.onopen = () => ws.send(JSON.stringify(this.setupMessage()));
      ws.onmessage = async (ev) => {
        let text = ev.data;
        if (text instanceof Blob) text = await text.text();
        else if (text instanceof ArrayBuffer) text = new TextDecoder().decode(text);
        let msg; try { msg = JSON.parse(text); } catch (e) { return; }
        if (msg.setupComplete && !settled) { settled = true; this.ready = true; resolve(); }
        this.dispatch(msg);
      };
      ws.onerror = () => { if (!settled) { settled = true; reject(new Error('Не удалось открыть соединение с Gemini')); } };
      ws.onclose = (ev) => {
        this.ready = false;
        if (!settled) { settled = true; reject(new Error(ev.reason || `Соединение закрыто (код ${ev.code})`)); }
        if (this.h.onClose) this.h.onClose({ code: ev.code, reason: ev.reason, byUs: this.closedByUs });
      };
    });
  }
  dispatch(msg) {
    const h = this.h;
    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted && h.onInterrupted) h.onInterrupted();
      for (const part of (sc.modelTurn && sc.modelTurn.parts) || []) {
        if (part.inlineData && part.inlineData.data && h.onAudio) {
          const m = /rate=(\d+)/.exec(part.inlineData.mimeType || '');
          h.onAudio(fromBase64(part.inlineData.data), m ? +m[1] : 24000);
        }
      }
      if (sc.inputTranscription && sc.inputTranscription.text && h.onHeard) h.onHeard(sc.inputTranscription.text);
      if (sc.outputTranscription && sc.outputTranscription.text && h.onSaid) h.onSaid(sc.outputTranscription.text);
      if (sc.turnComplete && h.onTurnComplete) h.onTurnComplete();
    }
    if (msg.toolCall && msg.toolCall.functionCalls) {
      const responses = msg.toolCall.functionCalls.map((fc) => {
        let result = 'ok';
        try { const r = h.onTool ? h.onTool(fc.name, fc.args || {}) : null; if (r !== undefined && r !== null) result = r; }
        catch (e) { result = { error: String(e && e.message || e) }; }
        return { id: fc.id, name: fc.name, response: { result } };
      });
      this.send({ toolResponse: { functionResponses: responses } });
    }
    if (msg.goAway && h.onGoAway) h.onGoAway(msg.goAway);
  }
  send(obj) { if (this.ws && this.ws.readyState === WebSocket.OPEN) { this.ws.send(JSON.stringify(obj)); return true; } return false; }
  // Текст от системы урока или от кнопки. Завершает ход и просит модель ответить.
  sendText(text) { return this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } }); }
  talkStart() { return this.send({ realtimeInput: { activityStart: {} } }); }
  talkChunk(bytes) { return this.send({ realtimeInput: { audio: { data: toBase64(bytes), mimeType: 'audio/pcm;rate=16000' } } }); }
  talkEnd() { return this.send({ realtimeInput: { activityEnd: {} } }); }
  close() { this.closedByUs = true; this.ready = false; if (this.ws) try { this.ws.close(1000); } catch (e) {} }
}
