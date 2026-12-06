// Microphone test: shows whether a microphone works, and finds the right one.

let testStream = null;        // microphone being tested
let testTimer = null;
let testReader = null;
let testRun = 0;              // used to ignore results from an older test

// Reads how loud a stream is, from 0 (silence) to 1.
function levelReader(stream) {
  if (!audio) audio = new AudioContext();
  audio.resume();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 512;
  const source = audio.createMediaStreamSource(stream);
  source.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  return {
    read() {
      analyser.getByteTimeDomainData(samples);
      return samples.reduce((top, value) => Math.max(top, Math.abs(value - 128)), 0) / 128;
    },
    stop: () => source.disconnect(),
  };
}

function setResult(text, state) {
  $("testResult").textContent = text;
  $("testResult").className = state || "";
}

function stopTest() {
  testRun++;
  clearInterval(testTimer);
  if (testReader) testReader.stop();
  if (testStream) testStream.getTracks().forEach((track) => track.stop());
  testReader = testStream = null;
  $("testMeter").firstElementChild.style.width = "0";
}

function micError(error) {
  const text = {
    NotAllowedError: "Microphone access is blocked. Click the lock icon next to the web address, allow the microphone, then reload.",
    NotFoundError: "No microphone was found. Plug one in or check that it is enabled.",
    NotReadableError: "The microphone could not be opened. Another app (Zoom, Teams, Discord, another tab) may be using it, or your system is blocking it.",
    OverconstrainedError: "That microphone is not available any more. Choose another one.",
  }[error && error.name];
  setResult(text || "The microphone could not be started.", "bad");
}

async function startTest(deviceId) {
  stopTest();
  const run = testRun;
  setResult("Starting...", "");
  let stream;
  try {
    stream = await navigator.mediaDevices
      .getUserMedia({ audio: micSettings(deviceId) })
      .catch((error) => (deviceId ? navigator.mediaDevices.getUserMedia({ audio: micSettings() }) : Promise.reject(error)));
  } catch (error) {
    if (run === testRun) micError(error);
    return;
  }
  if (run !== testRun) return stream.getTracks().forEach((track) => track.stop());

  testStream = stream;
  const track = stream.getAudioTracks()[0];
  const label = track.label || "Default microphone";
  fillTestList(track);
  testReader = levelReader(stream);
  const bar = $("testMeter").firstElementChild;
  const started = Date.now();
  let top = 0;
  setResult(`Say something. Using: ${label}`, "");

  testTimer = setInterval(() => {
    const level = testReader.read();
    top = Math.max(top, level);
    bar.style.width = Math.min(100, level * 300) + "%";
    const seconds = (Date.now() - started) / 1000;
    if (top > 0.03) setResult(`Working. Your voice is being picked up. (${label})`, "good");
    else if (track.muted && seconds > 1.5) {
      setResult("Your computer says this microphone is muted or blocked. See the help below.", "bad");
    } else if (seconds > 4) {
      setResult(`No sound from "${label}". Speak louder, or press Find my microphone.`, "bad");
    }
  }, 100);
}

async function fillTestList(track) {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const mics = devices.filter((device) => device.kind === "audioinput" && device.deviceId);
  const currentId = track && track.getSettings().deviceId;
  $("testSelect").replaceChildren(...mics.map((mic, index) => {
    const option = document.createElement("option");
    option.value = mic.deviceId;
    option.textContent = mic.label || `Microphone ${index + 1}`;
    option.selected = mic.deviceId === currentId;
    return option;
  }));
}

// Open a microphone for a moment and report how loud it was.
async function measureMic(deviceId, milliseconds) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const reader = levelReader(stream);
  let top = 0;
  const timer = setInterval(() => (top = Math.max(top, reader.read())), 50);
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
  clearInterval(timer);
  reader.stop();
  stream.getTracks().forEach((track) => track.stop());
  return top;
}

// Try every microphone while the person talks, and pick the loudest.
async function scanMics() {
  const buttons = [$("testScan"), $("testSelect")];
  buttons.forEach((item) => (item.disabled = true));
  try {
    stopTest();
    const run = testRun;
    let devices = await navigator.mediaDevices.enumerateDevices();
    if (!devices.some((device) => device.kind === "audioinput" && device.label)) {
      // Names are only given out after permission, so ask once.
      const ask = await navigator.mediaDevices.getUserMedia({ audio: true });
      ask.getTracks().forEach((track) => track.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    }
    const mics = devices.filter((device) => device.kind === "audioinput" && device.deviceId);
    if (!mics.length) return setResult("No microphone was found.", "bad");

    const results = [];
    for (const [index, mic] of mics.entries()) {
      if (run !== testRun || !$("micDialog").open) return;
      setResult(`Testing ${index + 1} of ${mics.length}: ${mic.label || "Microphone " + (index + 1)}. Keep talking...`, "");
      results.push({ mic, level: await measureMic(mic.deviceId, 1600).catch(() => 0) });
    }
    const best = results.reduce((top, item) => (item.level > top.level ? item : top));
    if (best.level < 0.008) {
      await startTest(preferredMic);
      return setResult(`None of your ${mics.length} microphones picked up sound. This usually means the computer is blocking the microphone. See the help below.`, "bad");
    }
    preferredMic = best.mic.deviceId;
    rememberMic(preferredMic);
    if (call && call.stream) useMic(preferredMic);
    await startTest(preferredMic);
    setResult(`Found it: ${best.mic.label || "microphone"}. It will be used for calls.`, "good");
  } catch (error) {
    micError(error);
  } finally {
    buttons.forEach((item) => (item.disabled = false));
  }
}

function openMicTest() {
  if (!navigator.mediaDevices) return toast("Microphone tests need the app to be opened over https.");
  if ($("micDialog").open) return;
  $("micDialog").showModal();
  startTest(preferredMic);
}

$("testMicButton").addEventListener("click", openMicTest);
$("micFix").addEventListener("click", openMicTest);
$("testScan").addEventListener("click", scanMics);
$("testClose").addEventListener("click", () => $("micDialog").close());
$("micDialog").addEventListener("close", stopTest);
$("testSelect").addEventListener("change", () => {
  preferredMic = $("testSelect").value;
  rememberMic(preferredMic);
  if (call && call.stream) useMic(preferredMic);
  startTest(preferredMic);
});
