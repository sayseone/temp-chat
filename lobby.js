// Online users list. There is no server of our own, so one of the online users
// quietly acts as the "lobby": everyone tells it their name, and it sends the
// list back. If that person leaves, another user takes over within a few seconds.

const LOBBY_ID = PREFIX + "lobby_host";   // cannot clash with a username (those have no underscore)
const MAX_USERS = 200;

let lobbyMember = null;       // my connection to the lobby (when I am not the lobby)
let lobbyHost = null;         // { peer, members: Map } while I am the lobby
let lobbyUsers = [];          // [{ name, busy }] shown on screen
let lobbyRetry = null;
let lobbyTimeout = null;
let lastSent = "";

const amBusy = () => Boolean(chatting || current || incoming);
const myState = () => ({ busy: amBusy(), listed: $("showMe").checked });

/* ---------- Joining ---------- */

function joinLobby() {
  if (!peer || !peer.open || lobbyMember || lobbyHost) return;
  const me = peer;
  const conn = me.connect(LOBBY_ID, { reliable: true });
  lobbyMember = conn;
  let opened = false;

  conn.on("open", () => {
    opened = true;
    clearTimeout(lobbyTimeout);
    lastSent = "";
    sendLobbyState();
  });
  conn.on("data", (data) => {
    if (data && data.type === "users") setLobbyUsers(data.users);
  });
  const lost = () => {
    if (lobbyMember !== conn) return;
    lobbyMember = null;
    clearTimeout(lobbyTimeout);
    setLobbyUsers([]);
    // A random pause stops everyone from trying to take over at the same moment.
    scheduleLobby(300 + Math.random() * 1500);
  };
  conn.on("close", lost);
  conn.on("error", lost);

  // Nobody answered: the lobby is empty, so I take it.
  lobbyTimeout = setTimeout(() => {
    if (opened || lobbyMember !== conn) return;
    lobbyMember = null;
    conn.close();
    becomeLobby();
  }, 6000);
}

// The server told me the lobby does not exist.
function lobbyMissing() {
  if (lobbyMember && !lobbyMember.open) {
    clearTimeout(lobbyTimeout);
    lobbyMember = null;
    becomeLobby();
  }
}

function scheduleLobby(delay) {
  clearTimeout(lobbyRetry);
  lobbyRetry = setTimeout(joinLobby, delay);
}

/* ---------- Being the lobby ---------- */

function becomeLobby() {
  if (!peer || lobbyHost) return;
  const mine = peer;
  const host = { peer: new Peer(LOBBY_ID), members: new Map() };
  lobbyHost = host;

  host.peer.on("open", () => broadcastLobby());
  host.peer.on("connection", (conn) => {
    const name = conn.peer.replace(PREFIX, "");
    if (!isValid(name)) return conn.close();
    // The same person reconnecting replaces the old connection.
    host.members.forEach((member, old) => member.name === name && old !== conn && host.members.delete(old));
    host.members.set(conn, { name, busy: false, listed: true });
    conn.on("data", (data) => {
      const member = host.members.get(conn);
      if (!member || !data || data.type !== "state") return;
      member.busy = data.busy === true;
      member.listed = data.listed !== false;
      broadcastLobby();
    });
    const gone = () => host.members.delete(conn) && broadcastLobby();
    conn.on("close", gone);
    conn.on("error", gone);
  });
  host.peer.on("disconnected", () => {
    setTimeout(() => lobbyHost === host && !host.peer.destroyed && host.peer.disconnected && host.peer.reconnect(), 3000);
  });
  host.peer.on("error", (error) => {
    // Someone else became the lobby first, or the server had a problem: try again later.
    if (lobbyHost !== host) return;
    lobbyHost = null;
    host.peer.destroy();
    scheduleLobby(error.type === "unavailable-id" ? 800 : 3000);
  });
  // Stop being the lobby if I go offline.
  host.owner = mine;
}

function broadcastLobby() {
  const host = lobbyHost;
  if (!host) return;
  const users = [];
  if ($("showMe").checked && peer && myName) users.push({ name: myName, busy: amBusy() });
  host.members.forEach((member, conn) => {
    if (member.listed && conn.open) users.push({ name: member.name, busy: member.busy });
  });
  users.length = Math.min(users.length, MAX_USERS);
  host.members.forEach((member, conn) => conn.open && conn.send({ type: "users", users }));
  setLobbyUsers(users);
}

/* ---------- Telling the lobby about me ---------- */

function sendLobbyState() {
  const state = JSON.stringify(myState());
  if (state === lastSent) return;
  lastSent = state;
  if (lobbyHost) broadcastLobby();
  else if (lobbyMember && lobbyMember.open) lobbyMember.send({ type: "state", ...myState() });
}

function leaveLobby() {
  clearTimeout(lobbyRetry);
  clearTimeout(lobbyTimeout);
  const conn = lobbyMember;
  const host = lobbyHost;
  lobbyMember = null;
  lobbyHost = null;
  lastSent = "";
  if (conn) conn.close();
  if (host) host.peer.destroy();
  setLobbyUsers([]);
}

// Runs every two seconds: shares changes, and repairs the lobby if it went missing.
setInterval(() => {
  if (!peer || !peer.open) return;
  if (!lobbyMember && !lobbyHost && !lobbyRetry) joinLobby();
  sendLobbyState();
}, 2000);

/* ---------- The list on screen ---------- */

function setLobbyUsers(list) {
  lobbyUsers = (Array.isArray(list) ? list : [])
    .filter((user) => user && isValid(user.name) && user.name !== myName)
    .slice(0, MAX_USERS)
    .map((user) => ({ name: user.name, busy: user.busy === true }))
    .sort((a, b) => a.busy - b.busy || a.name.localeCompare(b.name));
  renderUsers();
}

function renderUsers() {
  const rows = lobbyUsers.map((user) => {
    const row = document.createElement("li");
    const avatar = document.createElement("div");
    avatar.className = "avatar small";
    setAvatar(avatar, user.name);

    const text = document.createElement("div");
    text.className = "online-name";
    const name = document.createElement("strong");
    name.textContent = user.name;
    const state = document.createElement("small");
    state.textContent = user.busy ? "In a chat" : "Available";
    state.className = user.busy ? "busy" : "free";
    text.append(name, state);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.setAttribute("aria-label", `Chat with ${user.name}`);
    button.append(makeIcon("comment"), " ");
    const label = document.createElement("span");
    label.textContent = "Chat";
    button.append(label);
    button.disabled = user.busy || amBusy();
    button.addEventListener("click", () => requestChat(user.name));

    row.append(avatar, text, button);
    return row;
  });
  $("onlineList").replaceChildren(...rows);
  $("onlineEmpty").hidden = rows.length > 0;
  $("onlineCount").textContent = rows.length ? `(${rows.length})` : "";
}

$("showMe").addEventListener("change", () => {
  lastSent = "";
  sendLobbyState();
});
