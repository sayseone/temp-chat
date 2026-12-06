// Nothing is saved: everything disappears when the tab is closed or refreshed.

const PREFIX = "tempchat-v5-";        // avoids clashes with other apps on the shared server
const MAX_FILE = 50 * 1024 * 1024;    // 50 MB per file
const CHUNK = 64 * 1024;              // files are sent in small pieces
const WINDOW = 1024 * 1024;           // how far the sender may run ahead of the receiver
const EMOJIS = ["😀", "😂", "😊", "😍", "😎", "😢", "👍", "🙏", "🎉", "❤️", "🔥", "✅"];

const AVATARS = ["tiger.jpg", "fox.svg", "panda.svg", "cat.svg", "rabbit.svg", "bear.svg"];

const $ = (id) => document.getElementById(id);

let peer = null;          // my online account
let myName = "";
let current = null;       // connection I am requesting or chatting on
let incoming = null;      // request waiting for my answer
let chatting = false;     // true while a chat is live

let requestTimer, incomingTimer, toastTimer, typingTimer;
let lastTypingSent = 0;
let fileLinks = [];
let sendQueue = [];
let sending = null;       // file being sent now
let receiving = null;     // file being received now
let audio = null;
let replyingTo = null;    // id of the message I am replying to
const messages = new Map();   // messages that can be replied to

/* ---------- Helpers ---------- */

function toast(text) {
  clearTimeout(toastTimer);
  $("toast").textContent = text;
  $("toast").hidden = !text;
  if (text) toastTimer = setTimeout(() => ($("toast").hidden = true), 5000);
}

function showScreen(id) {
  ["loginScreen", "homeScreen", "chatScreen"].forEach((screen) => {
    $(screen).hidden = screen !== id;
  });
  document.body.classList.toggle("in-chat", id === "chatScreen");
}

const isValid = (name) => /^[a-z0-9]{3,20}$/.test(name);
const newId = () => Math.random().toString(36).slice(2, 12);
const isId = (value) => typeof value === "string" && /^[a-z0-9]{1,20}$/.test(value);
const readName = (input) => input.value.trim().toLowerCase();
const nameOf = (conn) => conn.peer.replace(PREFIX, "");

// The picture is worked out from the username, so both people see the same one.
function setAvatar(element, name) {
  const total = [...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) >>> 0, 0);
  element.style.backgroundImage = `url("avatars/${AVATARS[total % AVATARS.length]}")`;
}

function makeIcon(name) {
  const icon = document.createElement("i");
  icon.className = `fa-solid fa-${name}`;
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

// Put an icon and some text inside an element (text is never treated as HTML).
function setLabel(element, icon, text) {
  const label = document.createElement("span");
  label.textContent = text;
  element.replaceChildren(makeIcon(icon), " ", label);
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}

// A softer tone the caller hears while waiting.
function ringback() {
  if (!audio) return;
  audio.resume();
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  tone.frequency.value = 440;
  volume.gain.value = 0.05;
  tone.connect(volume).connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + 1);
}

function beep() {
  if (!audio) return;
  audio.resume();
  [0, 0.18].forEach((delay, i) => {
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    const start = audio.currentTime + delay;
    tone.frequency.value = i ? 880 : 660;
    volume.gain.setValueAtTime(0.15, start);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.15);
    tone.connect(volume).connect(audio.destination);
    tone.start(start);
    tone.stop(start + 0.15);
  });
}

/* ---------- Live hints while typing a username ---------- */

function checkInput(input, hint, button, emptyText) {
  const name = readName(input);
  let message = emptyText;
  let state = "";

  if (name) {
    state = "bad";
    if (/[^a-z0-9]/.test(name)) message = "Only letters and numbers, no spaces or symbols";
    else if (name.length < 3) message = "Type at least 3 characters";
    else if (button === $("connectButton") && name === myName) message = "That is your own username";
    else {
      state = "good";
      message = "Looks good";
    }
  }
  hint.textContent = message;
  hint.className = "hint " + state;
  button.disabled = state !== "good" || (button === $("connectButton") && current !== null && !chatting);
}

const checkLogin = () =>
  checkInput($("usernameInput"), $("usernameHint"), $("loginButton"), "3 to 20 letters or numbers");
const checkFriend = () =>
  checkInput($("friendInput"), $("friendHint"), $("connectButton"), "Type your friend's exact username");

$("usernameInput").addEventListener("input", checkLogin);
$("friendInput").addEventListener("input", checkFriend);

// Opened from an invite link? Fill in the friend's name.
const invited = (new URLSearchParams(location.search).get("user") || "").toLowerCase();
if (isValid(invited)) {
  $("friendInput").value = invited;
  $("inviteNote").textContent = `Choose your own username to chat with ${invited}.`;
  $("inviteNote").hidden = false;
}

/* ---------- 1. Go online / offline ---------- */

$("loginForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = readName($("usernameInput"));
  if (!isValid(name)) return;
  if (typeof Peer === "undefined") return toast("Could not load PeerJS. Check your internet and refresh.");

  // Browsers only allow sound after a click, so prepare it here.
  if (window.AudioContext) audio = audio || new AudioContext();

  $("loginButton").disabled = true;
  setLabel($("loginButton"), "spinner fa-spin", "Connecting...");
  const me = new Peer(PREFIX + name);
  peer = me;

  me.on("open", () => {
    if (me !== peer) return;
    myName = name;
    $("myName").textContent = name;
    setAvatar($("myAvatar"), name);
    if (!chatting && $("chatScreen").hidden) showScreen("homeScreen");
    checkFriend();
    joinLobby();
  });

  me.on("connection", (conn) => me === peer && handleRequest(conn));
  me.on("call", (media) => me === peer && handleCall(media));

  // Lost the server: an open chat keeps working, but search needs the server.
  me.on("disconnected", () => {
    setTimeout(() => {
      if (me === peer && !me.destroyed && me.disconnected) me.reconnect();
    }, 3000);
  });

  me.on("error", (error) => {
    if (me !== peer) return;
    if (error.type === "peer-unavailable") {
      if (String(error.message).includes(LOBBY_ID)) lobbyMissing();
      else if (current && !chatting) stopRequest("User not found. Check the username and ask your friend to stay online.");
    } else if (error.type === "unavailable-id") {
      goOffline("That username is in use. Choose another or try again shortly.");
    } else if (!$("loginScreen").hidden) {
      goOffline("Could not connect. Check your internet and try again.");
    } else {
      toast("Connection problem: " + error.type);
    }
  });
});

function goOffline(message) {
  const old = peer;
  leaveLobby();
  peer = null;
  if (current) stopRequest();
  clearIncoming();
  clearChat();
  if (old) old.destroy();
  myName = "";
  setLabel($("loginButton"), "arrow-right-to-bracket", "Go online");
  showScreen("loginScreen");
  checkLogin();
  toast(message);
}

$("offlineButton").addEventListener("click", () => goOffline("You are offline."));

$("inviteButton").addEventListener("click", async () => {
  const link = location.href.split(/[?#]/)[0] + "?user=" + myName;
  const local = location.protocol === "file:";
  try {
    await navigator.clipboard.writeText(link);
    toast(local ? "Link copied. It works for friends only after you put the app online." : "Invite link copied.");
  } catch {
    prompt("Copy this invite link:", link);
  }
});

/* ---------- 2. Requests ---------- */

$("searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  requestChat(readName($("friendInput")));
});

// Ask someone to chat. The name comes from the search box or the online list.
function requestChat(name) {
  if (!isValid(name) || name === myName || current || incoming) return;
  if (peer.disconnected) return toast("Reconnecting to the server. Try again in a moment.");

  current = peer.connect(PREFIX + name, { reliable: true });
  listen(current);
  $("connectButton").disabled = true;
  $("waitingText").textContent = `Waiting for ${name} to accept...`;
  $("waitingBox").hidden = false;
  requestTimer = setTimeout(
    () => cancelRequest("No answer. Your friend may be busy, or the network blocked the connection."),
    45000
  );
}

// Forget my outgoing request.
function stopRequest(message) {
  clearTimeout(requestTimer);
  const old = current;
  current = null;
  if (old) old.close();
  $("waitingBox").hidden = true;
  checkFriend();
  if (message) toast(message);
}

// Same, but also tell the other person so their popup closes.
function cancelRequest(message) {
  const conn = current;
  if (!conn || chatting) return;
  current = null;
  if (conn.open) sendAndClose(conn, "cancel");
  else {
    conn.on("open", () => sendAndClose(conn, "cancel"));
    setTimeout(() => conn.close(), 10000);
  }
  stopRequest(message);
}

$("cancelButton").addEventListener("click", () => cancelRequest("Request cancelled."));

// A message sent the instant a connection opens can get lost, so repeat it
// until the other side closes the connection (or give up after a few seconds).
function sendAndClose(conn, type) {
  const send = () => conn.open && conn.send({ type });
  send();
  const repeat = setInterval(send, 700);
  setTimeout(() => {
    clearInterval(repeat);
    conn.close();
  }, 6000);
}

function handleRequest(conn) {
  // A repeat request from the same person replaces the old one.
  if (incoming && incoming.peer === conn.peer) clearIncoming();

  // Only one live chat or request at a time.
  if (current || incoming) {
    conn.on("open", () => sendAndClose(conn, "busy"));
    return;
  }
  incoming = conn;
  listen(conn);
  incomingTimer = setTimeout(clearIncoming, 50000);
  conn.on("open", () => {
    if (incoming !== conn) return;
    const name = nameOf(conn);
    $("requestName").textContent = name;
    setAvatar($("requestAvatar"), name);
    $("requestWarning").hidden = $("chatScreen").hidden;
    $("requestDialog").showModal();
    beep();
    notify("New chat request", `${name} wants to chat`, "request");
  });
}

function clearIncoming() {
  clearTimeout(incomingTimer);
  const old = incoming;
  incoming = null;
  if (old) old.close();
  if ($("requestDialog").open) $("requestDialog").close();
  clearNotifications("request");
}

function rejectRequest() {
  if (!incoming) return;
  const conn = incoming;
  incoming = null;
  clearIncoming();
  sendAndClose(conn, "reject");
}

$("acceptButton").addEventListener("click", () => {
  if (!incoming || !incoming.open) return clearIncoming();
  const conn = incoming;
  incoming = null;
  clearIncoming();
  current = conn;
  conn.send({ type: "accept" });
  startChat();
});

$("rejectButton").addEventListener("click", rejectRequest);
$("requestDialog").addEventListener("cancel", (event) => {   // Escape key
  event.preventDefault();
  rejectRequest();
});

/* ---------- 3. Connection messages ---------- */

function listen(conn) {
  conn.on("data", (data) => {
    if (!data) return;
    if (conn === incoming && data.type === "cancel") {
      clearIncoming();
      return toast("The chat request was cancelled.");
    }
    // Ignore anything from someone who is not my current connection.
    if (conn !== current) return;

    if (!chatting) {
      if (data.type === "accept") startChat();
      if (data.type === "reject") stopRequest("Your request was rejected.");
      if (data.type === "busy") stopRequest("That user is busy. Try again later.");
      return;
    }

    if (data.type === "text" && typeof data.text === "string") {
      showTyping(false);
      const text = data.text.slice(0, 2000);
      const id = isId(data.id) && !messages.has(data.id) ? data.id : newId();
      addText(text, false, id, isId(data.replyTo) ? data.replyTo : null);
      notify(nameOf(conn), text, "message");
    } else if (data.type === "typing") showTyping(true);
    else if (data.type === "bye") endChat(`${nameOf(conn)} ended the chat.`);
    else if (data.type === "file-start") receiveStart(data);
    else if (data.type === "chunk") receiveChunk(data);
    else if (data.type === "progress") sendProgress(data);
    else if (data.type === "file-cancel") remoteCancel(data);
    else if (data.type === "screen-stop") remoteScreenStop(data);
    else if (data.type === "call-end") remoteCallEnd(data);
    else if (data.type === "call-state") remoteCallState(data);
  });

  const closed = () => {
    if (conn === incoming) clearIncoming();
    if (conn !== current) return;
    if (chatting) endChat(`${nameOf(conn)} disconnected.`);
    else stopRequest("The request could not be completed.");
  };
  conn.on("close", closed);
  conn.on("error", closed);
  conn.on("iceStateChanged", (state) => {
    if (state === "failed" || state === "closed") closed();
  });
}

/* ---------- 4. Chat ---------- */

function startChat() {
  clearTimeout(requestTimer);
  clearChat();
  chatting = true;
  const name = nameOf(current);
  $("waitingBox").hidden = true;
  $("friendName").textContent = name;
  setAvatar($("friendAvatar"), name);
  $("chatState").textContent = "Connected";
  setLive(true);
  showScreen("chatScreen");
  addSystem(`You are chatting with ${name}. Messages are not saved.`);
  toast("");
}

// The chat stays on screen until the user closes it.
function endChat(reason) {
  if (!chatting) return;
  endCall();
  stopRecording(false);
  clearReply();
  showTyping(false);
  if ($("endDialog").open) $("endDialog").close();
  chatting = false;
  const old = current;
  current = null;
  if (old) setTimeout(() => old.close(), 500);

  clearTimeout(typingTimer);
  if (sending) sending.stop();
  sendQueue.concat(sending || []).forEach((item) => item.ui.fail("Not delivered"));
  sendQueue = [];
  sending = null;
  if (receiving) receiving.ui.fail("Incomplete");
  receiving = null;

  $("chatState").textContent = "Chat ended";
  setLive(false);
  $("dropHint").hidden = true;
  addSystem(reason + " Save any files you need before leaving.");
  checkFriend();
}

function clearChat() {
  endCall();
  chatting = false;
  clearTimeout(typingTimer);
  if (sending) sending.stop();
  sending = null;
  sendQueue = [];
  receiving = null;
  fileLinks.forEach((url) => URL.revokeObjectURL(url));
  fileLinks = [];
  $("messages").textContent = "";
  $("messageInput").value = "";
  toggleEmojis(false);
  clearUnread();
  stopRecording(false);
  clearPlayers();
  closeViewer();
  clearReply();
  messages.clear();
  cancelled.clear();
  updateComposer();
}

// Switch the screen between a live chat and an ended one.
function setLive(live) {
  $("chatScreen").classList.toggle("live", live);
  $("composer").hidden = !live;
  $("endedBar").hidden = live;
  $("voiceButton").hidden = $("videoButton").hidden = $("leaveButton").hidden = !live;
}

$("leaveButton").addEventListener("click", () => $("endDialog").showModal());
$("stayButton").addEventListener("click", () => $("endDialog").close());
$("endButton").addEventListener("click", () => {
  $("endDialog").close();
  if (!chatting) return;
  current.send({ type: "bye" });
  endChat("You ended the chat.");
});

$("homeButton").addEventListener("click", () => {
  clearChat();
  $("friendInput").value = "";
  checkFriend();
  showScreen("homeScreen");
});

function showTyping(on) {
  clearTimeout(typingTimer);
  $("typing").hidden = !on;
  if (!chatting) return;
  $("chatState").textContent = on ? "typing..." : "Connected";
  if (on) typingTimer = setTimeout(() => showTyping(false), 2500);
}

/* Unread messages: while scrolled up, on the call screen, or in another tab */
let unreadBelow = 0;
let unreadCall = 0;
let unreadTab = 0;

const nearBottom = () => {
  const box = $("messages");
  return box.scrollHeight - box.scrollTop - box.clientHeight < 100;
};

function showCounts() {
  [["jumpCount", unreadBelow], ["callUnread", unreadCall]].forEach(([id, count]) => {
    $(id).textContent = count;
    $(id).hidden = !count;
  });
  document.title = unreadTab ? `(${unreadTab}) Temp Chat` : "Temp Chat";
}

function clearUnread() {
  unreadBelow = unreadCall = unreadTab = 0;
  $("jumpButton").hidden = true;
  showCounts();
}

function scrollToLatest() {
  $("messages").scrollTop = $("messages").scrollHeight;
  unreadBelow = 0;
  $("jumpButton").hidden = true;
  showCounts();
}

$("jumpButton").addEventListener("click", scrollToLatest);
$("messages").addEventListener("scroll", () => {
  $("jumpButton").hidden = nearBottom();
  if ($("jumpButton").hidden && unreadBelow) {
    unreadBelow = 0;
    showCounts();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    unreadTab = 0;
    showCounts();
  }
});

// Add an item and scroll down, unless the user is reading older messages.
function addToChat(element, mine) {
  const follow = mine || nearBottom();
  $("messages").appendChild(element);
  if (follow) scrollToLatest();
  const fromFriend = element.classList.contains("message") && !mine;
  if (fromFriend) {
    if (!follow) unreadBelow++;
    if (isCallFull()) unreadCall++;
    if (document.hidden) unreadTab++;
    showCounts();
  }
}

function addSystem(text) {
  const line = document.createElement("div");
  line.className = "system";
  line.textContent = text;
  addToChat(line, false);
}

// textContent (not innerHTML) stops a friend from injecting code into the page.
function makeBubble(text, mine) {
  const bubble = document.createElement("div");
  bubble.className = mine ? "message mine" : "message";

  const body = document.createElement("div");
  body.className = "text";
  body.textContent = text;

  const meta = document.createElement("span");
  meta.className = "meta";
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  meta.textContent = time;

  bubble.append(body, meta);
  return { bubble, body, meta, time };
}

function addText(text, mine, id, replyTo) {
  const parts = makeBubble("", mine);
  // Web addresses become links. Everything else stays plain text.
  text.split(/(https?:\/\/[^\s<>"]+)/).forEach((piece, index) => {
    if (index % 2 === 0) return parts.body.append(piece);
    const link = document.createElement("a");
    link.href = link.textContent = piece;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    parts.body.append(link);
  });
  registerMessage(id, parts.bubble, { mine, preview: text, replyTo });
  addToChat(parts.bubble, mine);
}

/* ---------- Replying to a message ---------- */

const authorOf = (item) => (item.mine ? "You" : $("friendName").textContent);

// Remember a message, show what it replies to, and add its reply button.
function registerMessage(id, bubble, { mine, preview, replyTo }) {
  if (replyTo) {
    const original = messages.get(replyTo);
    const quote = document.createElement("button");
    quote.type = "button";
    quote.className = "quote";
    const who = document.createElement("strong");
    who.textContent = original ? authorOf(original) : "Reply";
    const what = document.createElement("span");
    what.textContent = original ? original.preview : "Original message unavailable";
    quote.append(who, what);
    quote.addEventListener("click", () => {
      if (!original) return;
      original.bubble.scrollIntoView({ block: "center", behavior: "smooth" });
      original.bubble.classList.remove("flash");
      void original.bubble.offsetWidth;   // restart the animation
      original.bubble.classList.add("flash");
    });
    bubble.prepend(quote);
  }

  messages.set(id, { bubble, mine, preview: preview.slice(0, 120) });

  const button = document.createElement("button");
  button.type = "button";
  button.className = "reply-button";
  button.title = "Reply";
  button.setAttribute("aria-label", "Reply");
  button.append(makeIcon("reply"));
  button.addEventListener("click", () => setReply(id));
  bubble.append(button);

  // On touch screens, swiping a message to the right also replies.
  let start = null;
  bubble.addEventListener("touchstart", (event) => {
    const touch = event.touches[0];
    start = event.target.closest("input, video") ? null : { x: touch.clientX, y: touch.clientY };
  }, { passive: true });
  bubble.addEventListener("touchend", (event) => {
    if (!start) return;
    const touch = event.changedTouches[0];
    if (touch.clientX - start.x > 60 && Math.abs(touch.clientY - start.y) < 35) setReply(id);
    start = null;
  });
}

function setReply(id) {
  const item = messages.get(id);
  if (!chatting || !item || recording) return;
  replyingTo = id;
  $("replyName").textContent = `Replying to ${item.mine ? "yourself" : authorOf(item)}`;
  $("replyText").textContent = item.preview;
  $("replyBar").hidden = false;
  $("messageInput").focus();
}

function clearReply() {
  replyingTo = null;
  $("replyBar").hidden = true;
}

// Use the chosen reply once.
function takeReply() {
  const id = replyingTo;
  clearReply();
  return id;
}

$("replyCancel").addEventListener("click", clearReply);

// Show Send when there is text, otherwise the microphone.
function updateComposer() {
  const empty = !$("messageInput").value.trim();
  const mic = empty && typeof canRecord === "function" && canRecord();
  $("sendButton").disabled = empty;
  $("sendButton").hidden = mic;
  $("micButton").hidden = !mic;
}

$("messageForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("messageInput").value.trim();
  if (!text || !chatting) return;
  const id = newId();
  const replyTo = takeReply();
  current.send({ type: "text", text, id, replyTo });
  addText(text, true, id, replyTo);
  $("messageInput").value = "";
  updateComposer();
  toggleEmojis(false);
  lastTypingSent = 0;
  $("messageInput").focus();
});

function toggleEmojis(show) {
  $("emojiBar").hidden = !show;
  $("emojiButton").setAttribute("aria-expanded", show);
}
$("emojiButton").addEventListener("click", () => toggleEmojis($("emojiBar").hidden));

$("messageInput").addEventListener("input", () => {
  updateComposer();
  if (chatting && $("messageInput").value && Date.now() - lastTypingSent > 1200) {
    lastTypingSent = Date.now();
    current.send({ type: "typing" });
  }
});

EMOJIS.forEach((emoji) => {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = emoji;
  button.addEventListener("click", () => {
    const input = $("messageInput");
    if (input.value.length + emoji.length > input.maxLength) return;
    input.setRangeText(emoji, input.selectionStart, input.selectionEnd, "end");
    input.focus();
    input.dispatchEvent(new Event("input"));
  });
  $("emojiBar").appendChild(button);
});

/* ---------- 6. Voice and video calls ---------- */

let call = null;                  // the call that is ringing or running
const endedCalls = new Set();     // calls cancelled before they reached me

// The microphone choice is the only thing remembered in this browser (never chats or files).
const MIC_KEY = "tempchat-mic";
function rememberMic(id) {
  try {
    if (id) localStorage.setItem(MIC_KEY, id);
    else localStorage.removeItem(MIC_KEY);
  } catch {
    // Storage may be blocked. The app works without it.
  }
}
let preferredMic = (() => {
  try {
    return localStorage.getItem(MIC_KEY);
  } catch {
    return null;
  }
})();

// Clean voice settings. Laptops often have several microphones, so the choice can be changed.
function micSettings(deviceId) {
  const settings = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  if (deviceId) settings.deviceId = { exact: deviceId };
  return settings;
}

async function getMedia(video) {
  const camera = video ? { facingMode: "user" } : false;
  // If the chosen microphone has been unplugged, fall back to the default one.
  const first = preferredMic ? micSettings(preferredMic) : micSettings();
  return navigator.mediaDevices.getUserMedia({ audio: first, video: camera })
    .catch(() => navigator.mediaDevices.getUserMedia({ audio: micSettings(), video: camera }));
}

/* ----- Microphone level and choice ----- */

function stopMeter(mine) {
  clearInterval(mine.meter);
  clearTimeout(mine.silence);
  if (mine.meterSource) mine.meterSource.disconnect();
  mine.meter = mine.meterSource = null;
}

function startMeter(mine) {
  stopMeter(mine);
  const track = mine.stream && mine.stream.getAudioTracks()[0];
  if (!track || !audio) return;
  audio.resume();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 512;
  mine.meterSource = audio.createMediaStreamSource(new MediaStream([track]));
  mine.meterSource.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  const bar = document.querySelector("#micMeter span");
  let loud = Date.now();

  mine.meter = setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    const peak = samples.reduce((top, value) => Math.max(top, Math.abs(value - 128)), 0) / 128;
    bar.style.width = Math.min(100, peak * 300) + "%";
    if (peak > 0.02 || !track.enabled) loud = Date.now();
    // Nothing heard for a while: probably the wrong microphone.
    if (Date.now() - loud > 7000 && !mine.warned) {
      mine.warned = true;
      toast(track.muted
        ? "Your computer is blocking the microphone. Tap the wrench next to the level bar for help."
        : "Your microphone seems silent. Tap the wrench next to the level bar to test it.");
    }
  }, 100);
}

async function fillMicList(mine) {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  if (call !== mine) return;
  const mics = devices.filter((device) => device.kind === "audioinput" && device.deviceId);
  const current = mine.stream.getAudioTracks()[0];
  const currentId = current && current.getSettings().deviceId;
  $("micSelect").replaceChildren(...mics.map((mic, index) => {
    const option = document.createElement("option");
    option.value = mic.deviceId;
    option.textContent = mic.label || `Microphone ${index + 1}`;
    option.selected = mic.deviceId === currentId;
    return option;
  }));
  $("micCheck").hidden = !current;
  $("micSelect").hidden = mics.length < 2;
}

async function useMic(id) {
  const mine = call;
  if (!mine || !mine.stream || mine.switchingMic) return;
  const old = mine.stream.getAudioTracks()[0];
  const sender = mine.media.peerConnection.getSenders().find((item) => item.track === old);
  if (!old || !sender) return;
  mine.switchingMic = true;
  const wasOn = old.enabled;
  try {
    const fresh = await navigator.mediaDevices.getUserMedia({ audio: micSettings(id) });
    const track = fresh.getAudioTracks()[0];
    if (call !== mine) return track.stop();
    track.enabled = wasOn;
    await sender.replaceTrack(track);
    mine.stream.removeTrack(old);
    old.stop();
    mine.stream.addTrack(track);
    preferredMic = id;
    rememberMic(id);
    mine.warned = false;
    startMeter(mine);
  } catch {
    toast("Could not use that microphone.");
  } finally {
    mine.switchingMic = false;
    fillMicList(mine);
  }
}

$("micSelect").addEventListener("change", () => useMic($("micSelect").value));

function newCall(id, video) {
  if (recording) {
    stopRecording(false);
    toast("Voice recording stopped for the call.");
  }
  call = {
    id, video, media: null, stream: null, cameras: [], remote: {},
    ringer: null, timeout: null, clock: null, myShare: null, theirShare: null,
  };
  $("voiceButton").disabled = $("videoButton").disabled = true;
  return call;
}

const isCallFull = () => !$("callPanel").hidden && !$("callPanel").classList.contains("mini");

// Show the full call screen, or shrink it to a bar so the chat can be used.
function setCallView(full) {
  $("callPanel").classList.toggle("mini", !full);
  // Keep keyboard focus off the chat while the call screen covers it.
  document.querySelectorAll("#chatScreen > header, #thread, #composer, #endedBar")
    .forEach((part) => (part.inert = full));
  if (full) {
    $("minimizeButton").focus();
  } else {
    unreadCall = 0;
    scrollToLatest();
  }
}

function showCallPanel(text) {
  const name = nameOf(current);
  $("callPanel").className = call.video ? "no-preview" : "voice";
  $("callKind").textContent = call.video ? "Video call" : "Voice call";
  $("callPeer").textContent = name;
  setAvatar($("callPeerAvatar"), name);
  $("callState").textContent = text;
  document.querySelector("#callPanel .pulse").classList.add("ringing");
  $("remoteStatus").hidden = true;
  setControl($("muteButton"), false, "microphone", "Mute");
  setControl($("cameraButton"), false, "video", "Camera off");
  $("muteButton").disabled = $("cameraButton").disabled = true;
  $("cameraButton").hidden = !call.video;
  $("flipButton").hidden = true;
  $("shareButton").hidden = !canShareScreen();
  $("shareButton").disabled = true;
  setControl($("shareButton"), false, "display", "Share");
  $("shareStatus").hidden = true;
  $("micCheck").hidden = true;
  $("callPanel").hidden = false;
  toggleEmojis(false);
  setCallView(true);
}

function setControl(button, pressed, icon, text) {
  setLabel(button, icon, text);
  button.setAttribute("aria-pressed", pressed);
  button.setAttribute("aria-label", text);
}

async function useStream(mine, stream) {
  mine.stream = stream;
  $("localVideo").srcObject = stream;
  $("muteButton").disabled = false;
  startMeter(mine);
  fillMicList(mine);
  const hasVideo = stream.getVideoTracks().length > 0;
  $("cameraButton").disabled = !hasVideo;
  $("callPanel").classList.toggle("no-preview", !hasVideo);
  if (!hasVideo) return;
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  if (call !== mine) return;
  mine.cameras = devices.filter((device) => device.kind === "videoinput");
  $("flipButton").hidden = mine.cameras.length < 2;
}

// Tell my friend whether my microphone and camera are on.
function sendCallState() {
  if (!call || !call.stream || !chatting) return;
  current.send({
    type: "call-state",
    id: call.id,
    muted: !call.stream.getAudioTracks().some((track) => track.enabled),
    cameraOff: !call.stream.getVideoTracks().some((track) => track.enabled),
  });
}

function showRemoteState() {
  const { muted, cameraOff } = call.remote;
  const notes = [];
  if (muted) notes.push("muted");
  if (call.video && cameraOff) notes.push("camera off");
  $("remoteStatus").textContent = `${nameOf(current)}: ${notes.join(", ")}`;
  $("remoteStatus").hidden = !notes.length;
  $("callPanel").classList.toggle("show-video", Boolean(call.video && call.clock && !cameraOff));
}

function remoteCallState(data) {
  if (!call || call.id !== data.id) return;
  call.remote = { muted: data.muted === true, cameraOff: data.cameraOff === true };
  showRemoteState();
}

// Use the next camera, for example front and back on a phone.
async function flipCamera() {
  const mine = call;
  if (!mine || !mine.stream || mine.flipping) return;
  const old = mine.stream.getVideoTracks()[0];
  const sender = mine.media.peerConnection.getSenders().find((item) => item.track === old);
  if (!old || !sender) return;
  mine.flipping = true;

  const oldId = old.getSettings().deviceId;
  const index = mine.cameras.findIndex((camera) => camera.deviceId === oldId);
  const next = mine.cameras[(index + 1) % mine.cameras.length];
  const open = (id) => navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: id } } });
  const enabled = old.enabled;
  old.stop();   // many phones allow only one open camera

  try {
    const fresh = await open(next.deviceId).catch(() => {
      toast("Could not switch the camera.");
      return open(oldId);
    });
    const track = fresh.getVideoTracks()[0];
    if (call !== mine) return track.stop();
    track.enabled = enabled;
    mine.stream.removeTrack(old);
    mine.stream.addTrack(track);
    await sender.replaceTrack(track);
    $("localVideo").classList.toggle("rear", track.getSettings().facingMode === "environment");
  } catch {
    if (call === mine) toast("The camera stopped. End the call and try again.");
  } finally {
    mine.flipping = false;
  }
}

// Events shared by outgoing and incoming calls.
function watchCall(mine) {
  mine.media.on("stream", (remote) => {
    if (call !== mine) return;
    // This runs once for sound and again for video, so only attach the stream once.
    if ($("remoteVideo").srcObject !== remote) $("remoteVideo").srcObject = remote;
    $("remoteVideo").play().catch((error) => {
      if (error.name === "NotAllowedError") toast("Tap the screen to hear the call.");
    });
    if (mine.clock) return;
    clearInterval(mine.ringer);
    document.querySelector("#callPanel .pulse").classList.remove("ringing");
    clearTimeout(mine.timeout);
    const started = Date.now();
    const tick = () => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      $("callState").textContent = time;
    };
    tick();
    mine.clock = setInterval(tick, 1000);
    showRemoteState();
    sendCallState();
    $("shareButton").disabled = false;
  });

  const lost = () => call === mine && endCall("Call ended.", "ended");
  mine.media.on("close", lost);
  mine.media.on("error", lost);
  mine.media.on("iceStateChanged", (state) => {
    if (state === "failed" || state === "closed") lost();
  });
}

async function startCall(video) {
  if (!chatting || call) return;
  if (!navigator.mediaDevices) return toast("Calls need the app to be opened over https or localhost.");
  if (peer.disconnected) return toast("Reconnecting to the server. Try again in a moment.");

  const mine = newCall(Math.random().toString(36).slice(2), video);
  showCallPanel("Starting...");

  let stream;
  try {
    stream = await getMedia(video);
  } catch {
    if (call === mine) endCall(`Allow access to your ${video ? "camera and microphone" : "microphone"} to call.`);
    return;
  }
  // The call may have been cancelled while the permission question was open.
  if (call !== mine) return stream.getTracks().forEach((track) => track.stop());

  useStream(mine, stream);
  mine.media = peer.call(current.peer, stream, { metadata: { id: mine.id, video } });
  if (!mine.media) return endCall("Could not start the call.");
  watchCall(mine);
  $("callState").textContent = "Ringing...";
  ringback();
  mine.ringer = setInterval(ringback, 3000);
  mine.timeout = setTimeout(() => endCall("No answer.", "cancelled"), 40000);
}

function handleCall(media) {
  if (media.metadata && media.metadata.kind === "screen") return handleScreen(media);
  const { id, video } = media.metadata || {};
  // Only the person I am chatting with can call me.
  if (!chatting || media.peer !== current.peer || typeof id !== "string") return media.close();
  if (endedCalls.has(id)) return media.close();
  if (call) {
    current.send({ type: "call-end", id, reason: "busy" });
    return media.close();
  }

  const mine = newCall(id, video === true);
  mine.media = media;
  watchCall(mine);
  const name = nameOf(current);
  $("callName").textContent = name;
  $("callText").textContent = `Incoming ${mine.video ? "video" : "voice"} call`;
  $("voiceAnswerButton").hidden = !mine.video;
  if ($("endDialog").open) $("endDialog").close();
  setAvatar($("callAvatar"), name);
  $("callDialog").showModal();
  beep();
  mine.ringer = setInterval(beep, 2000);
  notify(name, $("callText").textContent, "call");
  mine.timeout = setTimeout(() => endCall("Missed call.", "ended"), 45000);
}

async function answerCall(withCamera) {
  const mine = call;
  if (!mine || mine.stream || !$("callDialog").open) return;
  clearNotifications("call");
  clearInterval(mine.ringer);
  clearTimeout(mine.timeout);
  $("callDialog").close();
  if (!navigator.mediaDevices) return endCall("This browser cannot make calls here.", "failed");
  showCallPanel("Connecting...");

  let stream;
  try {
    // If the camera is not available, still answer with sound only.
    stream = await getMedia(mine.video && withCamera).catch(() => getMedia(false));
  } catch {
    if (call === mine) endCall("Allow access to your microphone to answer.", "failed");
    return;
  }
  if (call !== mine) return stream.getTracks().forEach((track) => track.stop());

  useStream(mine, stream);
  mine.timeout = setTimeout(() => endCall("Could not connect the call.", "failed"), 30000);
  mine.media.answer(stream);
}

// reason is sent to the other person; leave it out if they already know.
function endCall(message, reason) {
  const old = call;
  if (!old) return;
  call = null;
  endScreenShare(old);
  clearNotifications("call");
  clearInterval(old.ringer);
  clearInterval(old.clock);
  clearTimeout(old.timeout);
  if (reason && chatting) current.send({ type: "call-end", id: old.id, reason });
  stopMeter(old);
  if (old.stream) old.stream.getTracks().forEach((track) => track.stop());
  if (old.media) old.media.close();
  $("remoteVideo").srcObject = $("localVideo").srcObject = null;
  $("localVideo").classList.remove("rear");
  $("callPanel").hidden = true;
  setCallView(false);
  if ($("callDialog").open) $("callDialog").close();
  $("voiceButton").disabled = $("videoButton").disabled = false;
  if (message) addSystem(message);
}

function remoteCallEnd({ id, reason }) {
  if (!call || call.id !== id) return endedCalls.add(id);
  const messages = {
    declined: "Call declined.",
    busy: "Your friend is busy with another call. Try again.",
    cancelled: "Missed or cancelled call.",
    failed: "Your friend could not join the call.",
  };
  endCall(messages[reason] || "Call ended.");
}

// Switch my microphone or camera on and off. Each pair is [icon, text].
function toggleTracks(tracks, button, whenOn, whenOff) {
  tracks.forEach((track) => (track.enabled = !track.enabled));
  const off = Boolean(tracks[0]) && !tracks[0].enabled;
  setControl(button, off, ...(off ? whenOff : whenOn));
  sendCallState();
}

$("voiceButton").addEventListener("click", () => startCall(false));
$("videoButton").addEventListener("click", () => startCall(true));
$("answerButton").addEventListener("click", () => answerCall(true));
$("voiceAnswerButton").addEventListener("click", () => answerCall(false));
$("declineButton").addEventListener("click", () => endCall("You declined the call.", "declined"));
$("callDialog").addEventListener("cancel", (event) => {   // Escape key
  event.preventDefault();
  endCall("You declined the call.", "declined");
});
$("hangupButton").addEventListener("click", () => endCall("Call ended.", "ended"));
$("minimizeButton").addEventListener("click", () => {
  setCallView(false);
  $("messageInput").focus();
});
$("expandButton").addEventListener("click", () => setCallView(true));
document.querySelector(".call-info").addEventListener("click", () => {
  if (!isCallFull()) setCallView(true);
});
$("flipButton").addEventListener("click", flipCamera);
$("muteButton").addEventListener("click", () =>
  call && call.stream && toggleTracks(call.stream.getAudioTracks(), $("muteButton"),
    ["microphone", "Mute"], ["microphone-slash", "Unmute"]));
$("cameraButton").addEventListener("click", () => {
  if (!call || !call.stream) return;
  toggleTracks(call.stream.getVideoTracks(), $("cameraButton"),
    ["video", "Camera off"], ["video-slash", "Camera on"]);
  $("callPanel").classList.toggle("camera-off", $("cameraButton").getAttribute("aria-pressed") === "true");
});

// Tap the small video to swap the two pictures. Any tap also retries blocked sound.
$("callPanel").addEventListener("click", (event) => {
  if ($("remoteVideo").srcObject) $("remoteVideo").play().catch(() => {});
  const camera = event.target.id === "localVideo" || event.target.id === "remoteVideo";
  if (camera && !$("callPanel").classList.contains("show-screen")) $("callPanel").classList.toggle("swapped");
});

/* ---------- Leaving the page ---------- */

// Warn before a refresh or close would erase the chat.
window.addEventListener("beforeunload", (event) => {
  if (!$("chatScreen").hidden) {
    event.preventDefault();
    event.returnValue = "";
  }
});

// Tell the other side and free the username when the tab closes.
window.addEventListener("pagehide", () => {
  leaveLobby();
  if (peer) peer.destroy();
});

// If the browser restores this page from its back/forward cache, start fresh.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

checkLogin();
