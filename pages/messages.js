import {

supabase,
getAuthUser,
getUserProfile,

getInboxConversations,
getConversationThread,
sendConversationMessage,

pinConversation,
unpinConversation,
archiveConversation,
getConversationPreferences,

updatePresence,
getUserPresence,

getMessageAttachments

} from "../js/api.js";
import { renderDashboardShell, renderDashboardPageHeading } from "./dashboard.js";
import { toast } from "../js/ui.js";

/* PHASE 6C — Messages reply draft persistence. Reuses the
   SAME shared user-scoped draftStore foundation with its
   own workflow name (hufa:draft:messageReply:<userId>).
   ONLY the typed reply text is stored — no tokens, no auth
   data, no attachments, no unrelated conversation data. */
import {
  saveDraft as saveMessageReplyDraftRecord,
  loadDraft as loadMessageReplyDraftRecord,
  clearDraft as clearMessageReplyDraftRecord
} from "../js/draftStore.js";

let realtimeChannel = null;
let activeConversation = null;
const threadScrollPositions = new Map();
let searchDebounceTimer = null;

let threadLoading = false;
const readUpdatesInFlight = new Set();
const locallyHandledReadMessageIds = new Set();
const observedIncomingMessageIds = new Set();

let crmSearch = "";
let crmFilter = "all";
let senderDisplayName = "You";
let currentMessagingUserId = null;
const pendingMessagesByConversation = new Map();

/* CRM "Message Lead" hand-off payload. Read
once at page init (then removed from
sessionStorage) and kept here so every
loadMessages() run — including bounded
retries — can still resolve the lead's
canonical conversation. */
let pendingCrmHandoff = null;

/* Guards against a stale async loadMessages()
render clobbering a newer one (e.g. direct
refresh racing the realtime-triggered refresh
after Mark Read writes to the messages table). */
let loadSequence = 0;

let conversationPrefs = [];

/* =========================================
PHASE 6C — MESSAGES REPLY DRAFT (draftStore)
Persist each conversation's typed reply so it survives
refresh / SPA navigation / thread re-renders until the
reply is successfully sent. Reuses the shared user-scoped
draftStore (hufa:draft:messageReply:<userId>) — no
separate storage and no IndexedDB.

Identity: the DOM id replyBox-<index> is deliberately NOT
trusted (loadMessages() re-sorts the list, so an index can
point at a different conversation). The project's own
established stable identity — the buyer + vehicle pair
(otherUser + latest.vehicle_id), the same pair used by
activeConversation and the CRM hand-off matching — is used
as the per-conversation draft key inside ONE draft record
per user. A composite draft key was deliberately NOT used:
draftStore's sanitizeKeyPart converts ':' to '_', which
would break the existing purgeUserDrafts suffix matching on
sign-out. Only plain string reply text is stored — no
message ids, no tokens, no auth data, no attachments.
========================================= */

const MESSAGE_REPLY_DRAFT_WORKFLOW = "messageReply";

let messageReplyDraftSaveTimer = null;

/* Pending autosave context captured at input time
(conversation identity + text) so a list re-sort between
keystroke and save can never mis-associate text with the
wrong conversation. */
let messageReplyDraftPending = null;

/* The conversation whose reply box is currently rendered.
Tracked at thread render time (openConversation). */
let messageReplyDraftActive = null;

/* Same sanitization contract as draftStore's internal
sanitizeKeyPart, applied to identity parts used as
data-map keys. */
function sanitizeMessageReplyDraftKeyPart(value){
  const raw = String(value || "").trim();
  if(!raw){ return ""; }
  const cleaned =
  raw.replace(/[^A-Za-z0-9-_]/g, "_").slice(0, 80);
  return cleaned.replace(/^_+|_+$/g, "") || "";
}

/* Builds the stable per-conversation draft key from the
project's buyer + vehicle pair. */
function buildMessageReplyDraftKey(otherUserId, vehicleId){
  const u =
  sanitizeMessageReplyDraftKeyPart(otherUserId);
  const v =
  sanitizeMessageReplyDraftKeyPart(vehicleId);
  if(!u || !v){ return ""; }
  return `u_${u}_v_${v}`;
}

/* Resolves the stable identity of the conversation a
replyBox-<index> currently belongs to. Returns "" when the
index no longer resolves (list re-sorted/removed). */
function messageReplyDraftKeyForIndex(index){
  const conversation =
  (window.currentConversations || [])[index];
  if(!conversation){ return ""; }
  return buildMessageReplyDraftKey(
    conversation.otherUser,
    conversation.latest?.vehicle_id
  );
}

/* Allowlist guard: the reply draft data must be a plain
object of safe conversation keys to string reply text.
Anything else is rejected so unsafe data can never enter a
textarea. */
function isSafeMessageReplyDraftMap(value){
  if(
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ){
    return false;
  }
  for(const key of Object.keys(value)){
    if(
      key !== sanitizeMessageReplyDraftKeyPart(key)
    ){ return false; }
    if(typeof value[key] !== "string"){ return false; }
  }
  return true;
}

/* Resolves the current authenticated user id via the SAME
auth helper the rest of the messaging pipeline uses.
Returns "" when signed out so no shared/anonymous draft
can leak between users. */
async function resolveMessageReplyDraftUserId(){
  try{
    const user = await getAuthUser();
    const id = user?.id;
    return typeof id === "string" && id ? id : "";
  }catch(e){
    return "";
  }
}

/* Removes one conversation's entry from the user's reply
draft map; clears the whole record when the map becomes
empty so no unnecessary empty records are stored. */
async function removeMessageReplyDraftEntry(userId, convKey){
  try{
    const map =
    loadMessageReplyDraftRecord(
      MESSAGE_REPLY_DRAFT_WORKFLOW,
      userId
    );
    if(!isSafeMessageReplyDraftMap(map)){ return; }
    if(
      !Object.prototype.hasOwnProperty.call(map, convKey)
    ){ return; }
    delete map[convKey];
    if(Object.keys(map).length){
      saveMessageReplyDraftRecord(
        MESSAGE_REPLY_DRAFT_WORKFLOW,
        userId,
        map
      );
    }else{
      clearMessageReplyDraftRecord(
        MESSAGE_REPLY_DRAFT_WORKFLOW,
        userId
      );
    }
  }catch(e){}
}

/* Persists the CURRENT reply text for the pending
conversation. Prefers the live textarea value when it is
non-empty (an empty live box right after a thread
re-render must not wipe the captured text before the async
restore lands). An empty textarea removes the entry
instead of storing an empty record. Failures are silent
and never block messaging. */
async function persistMessageReplyDraftNow(){
  try{
    const pending = messageReplyDraftPending;
    messageReplyDraftPending = null;
    if(!pending || !pending.convKey){ return; }
    let text =
    typeof pending.text === "string" ? pending.text : "";
    if(
      messageReplyDraftActive &&
      messageReplyDraftActive.convKey === pending.convKey
    ){
      const liveBox =
      document.getElementById(
        `replyBox-${messageReplyDraftActive.index}`
      );
      if(liveBox){
        const live =
        typeof liveBox.value === "string" ? liveBox.value : "";
        if(live.trim()){
          text = live;
        }else if(!text.trim()){
          text = "";
        }
      }
    }
    const userId =
    await resolveMessageReplyDraftUserId();
    if(!userId){ return; }
    if(!text.trim()){
      await removeMessageReplyDraftEntry(
        userId,
        pending.convKey
      );
      return;
    }
    const map =
    loadMessageReplyDraftRecord(
      MESSAGE_REPLY_DRAFT_WORKFLOW,
      userId
    );
    const safeMap =
    isSafeMessageReplyDraftMap(map) ? map : {};
    safeMap[pending.convKey] = text;
    saveMessageReplyDraftRecord(
      MESSAGE_REPLY_DRAFT_WORKFLOW,
      userId,
      safeMap
    );
  }catch(e){
    /* Draft persistence is best-effort only. */
  }
}

/* Debounced autosave. Captures the current conversation
identity + text at input time; a switch to another
conversation flushes the previous one's pending save
immediately so its text is never lost or mis-associated. */
function scheduleMessageReplyDraftSave(convKey, capturedText){
  if(!convKey){ return; }
  if(
    messageReplyDraftPending &&
    messageReplyDraftPending.convKey !== convKey
  ){
    if(messageReplyDraftSaveTimer){
      clearTimeout(messageReplyDraftSaveTimer);
      messageReplyDraftSaveTimer = null;
    }
    persistMessageReplyDraftNow();
  }
  messageReplyDraftPending = {
    convKey,
    text:
      typeof capturedText === "string" ? capturedText : ""
  };
  if(messageReplyDraftSaveTimer){
    clearTimeout(messageReplyDraftSaveTimer);
  }
  messageReplyDraftSaveTimer = setTimeout(()=>{
    messageReplyDraftSaveTimer = null;
    persistMessageReplyDraftNow();
  }, 600);
}

/* Restores the saved draft for ONE conversation into its
freshly rendered reply box. Never overwrites content that
is already in the box and never touches sent messages
(those live in the messages table, not here). */
async function restoreMessageReplyDraft(index){
  try{
    const convKey =
    messageReplyDraftKeyForIndex(index);
    if(!convKey){ return; }
    let replyBox =
    document.getElementById(`replyBox-${index}`);
    if(!replyBox || replyBox.value){ return; }
    const userId =
    await resolveMessageReplyDraftUserId();
    if(!userId){ return; }
    /* A realtime refresh may have re-rendered the thread
    while we were loading: only fill a box that still
    belongs to this conversation. */
    if(
      messageReplyDraftActive &&
      messageReplyDraftActive.convKey !== convKey
    ){ return; }
    replyBox =
    document.getElementById(`replyBox-${index}`);
    if(!replyBox || replyBox.value){ return; }
    const map =
    loadMessageReplyDraftRecord(
      MESSAGE_REPLY_DRAFT_WORKFLOW,
      userId
    );
    if(!isSafeMessageReplyDraftMap(map)){ return; }
    const text = map[convKey];
    if(typeof text === "string" && text){
      replyBox.value = text;
    }
  }catch(e){
    /* Restore is best-effort only. */
  }
}

/* Clears ONLY the given conversation's reply draft entry
(called after a successful send). Cancels any pending
debounced write first so nothing can re-save it. */
async function clearMessageReplyDraftForConversation(convKey){
  if(messageReplyDraftSaveTimer){
    clearTimeout(messageReplyDraftSaveTimer);
    messageReplyDraftSaveTimer = null;
  }
  messageReplyDraftPending = null;
  if(!convKey){ return; }
  const userId =
  await resolveMessageReplyDraftUserId();
  if(!userId){ return; }
  await removeMessageReplyDraftEntry(userId, convKey);
}

/* PHASE 6C — ONE delegated autosave listener for ALL reply
boxes (module scope, registered once; thread re-renders
never re-register it — follows the page's existing
delegated/oninput binding pattern rather than adding
per-render listeners). */
document.addEventListener(
  "input",
  function(e){
    const target = e.target;
    if(
      !target ||
      typeof target.id !== "string" ||
      target.id.indexOf("replyBox-") !== 0
    ){
      return;
    }
    const index =
    Number(target.id.slice("replyBox-".length));
    if(!Number.isInteger(index) || index < 0){ return; }
    const convKey =
    messageReplyDraftKeyForIndex(index);
    if(!convKey){ return; }
    scheduleMessageReplyDraftSave(
      convKey,
      typeof target.value === "string" ? target.value : ""
    );
  }
);

export function MessagesPage(){

setTimeout(initMessagesPage,0);

return `

${renderDashboardShell({
  activeNav: "messages",
  mobileTitle: "Messages",
  content: `
<div class="max-w-7xl mx-auto px-4 md:px-6 py-6 msg-page">

${renderDashboardPageHeading("messages")}

<div class="card p-4 md:p-5 mb-4 msg-toolbar-card">

<div class="
msg-toolbar
flex
flex-col
sm:flex-row
gap-3
sm:items-center
sm:justify-between
">

<div class="relative w-full sm:max-w-xs">

<input
id="crmSearch"
type="text"
class="crm-search"
placeholder="Search buyers, vehicles or messages..."
autocomplete="off"
/>

<button
id="crmSearchClear"
type="button"
class="msg-search-clear hidden"
onclick="clearMessagesSearch()"
aria-label="Clear search"
>
✕
</button>

<p class="msg-search-hint">Press Esc to clear</p>

</div>

<div class="crm-filter-row msg-filter-row">

<button class="crm-filter-btn active" data-filter="all" aria-pressed="true">All</button>

<button class="crm-filter-btn" data-filter="unread" aria-pressed="false">Unread</button>

<button class="crm-filter-btn" data-filter="pinned" aria-pressed="false">Pinned</button>

</div>

</div>

</div>

<div
id="messagesContainer"
class="msg-workspace">

<!-- Initial skeleton state: shown immediately on first paint so the page
     never displays an empty area before conversations load. loadMessages()
     replaces this with the two-column messaging workspace (conversation
     list + active conversation). -->
<div class="msg-workspace-grid">

<div class="msg-list">

${renderConversationSkeletons(3)}

</div>

</div>
<div class="msg-thread-col">

<div class="msg-thread-card msg-thread-placeholder">

<div class="msg-chat-header">

<div class="msg-avatar msg-avatar-idle">HU</div>

<div class="min-w-0">

<p class="msg-chat-title">Select a conversation</p>

<p class="msg-chat-sub">Choose a buyer conversation from the list to view its full message history.</p>

</div>

</div>

<div class="msg-chat-body msg-chat-body-empty">

<div class="space-y-3 w-full max-w-sm">

<div class="skeleton-shimmer h-10 w-2/3 rounded-2xl"></div>

<div class="skeleton-shimmer h-10 w-1/2 rounded-2xl ml-auto"></div>

<div class="skeleton-shimmer h-10 w-3/5 rounded-2xl"></div>

</div>

</div>

</div>

</div>

</div>

</div>

</div>
  `}
)}

<div
id="imageLightbox"
class="image-lightbox hidden"
onclick="closeImageLightbox()"
>

<img
id="lightboxImage"
class="lightbox-image"
/>

</div>

`;


}

/* =========================================
LOADING SKELETONS (PHASE 10)
Mirror the eventual content — conversation cards
(title + badge, vehicle meta, message preview,
timestamp and action buttons) and chat bubbles
(alternating left/right) — using the shared
.skeleton-shimmer language from css/styles.css.
Replaced by loadMessages()/openConversation() with
real content or the existing empty states.
========================================= */

function renderConversationSkeletons(count = 3){

const skeletonCard = () => `

<div class="
card
p-6
message-conversation-card
">

  <div class="
  flex
  justify-between
  items-start
  gap-6
  flex-wrap
  ">

    <div class="flex-1 min-w-[220px]">

      <div class="flex items-center gap-2 flex-wrap">
        <div class="skeleton-shimmer h-6 w-48 rounded-md"></div>
        <div class="skeleton-shimmer h-5 w-20 rounded-full"></div>
      </div>

      <div class="mt-2">
        <div class="skeleton-shimmer h-3.5 w-40 rounded"></div>
      </div>

      <div class="mt-4 space-y-1.5">
        <div class="skeleton-shimmer h-3.5 w-full max-w-md rounded"></div>
        <div class="skeleton-shimmer h-3.5 w-2/3 max-w-xs rounded"></div>
      </div>

      <div class="mt-3">
        <div class="skeleton-shimmer h-3 w-24 rounded"></div>
      </div>

    </div>

    <div class="
    flex
    flex-col
    gap-2
    items-stretch
    sm:items-end
    w-full
    sm:w-auto
    ">

      <div class="skeleton-shimmer h-10 w-full sm:w-32 rounded-lg"></div>

      <div class="flex flex-wrap gap-2 w-full sm:w-auto sm:justify-end">
        <div class="skeleton-shimmer h-9 w-24 rounded-lg"></div>
        <div class="skeleton-shimmer h-9 w-24 rounded-lg"></div>
        <div class="skeleton-shimmer h-9 w-20 rounded-lg"></div>
      </div>

    </div>

  </div>

</div>

`;

return Array(count).fill(0).map(()=>skeletonCard()).join("");

}

function renderThreadSkeleton(){

const bubble = (side) => `

<div class="
message-bubble
${side === "left" ? "message-received" : "message-sent"}
">

  <div class="space-y-1.5">
    <div class="skeleton-shimmer h-3.5 w-48 rounded"></div>
    <div class="skeleton-shimmer h-3.5 w-32 rounded"></div>
  </div>

  <div class="mt-2 flex items-center justify-end gap-2">
    <div class="skeleton-shimmer h-2.5 w-16 rounded"></div>
  </div>

</div>

`;

return `

<div class="space-y-4">

  <div class="message-thread-shell">

    ${bubble("left")}
    ${bubble("right")}
    ${bubble("left")}

  </div>

</div>

`;

}

async function initMessagesPage(){

  

conversationPrefs =
await getConversationPreferences();

try{
  const [authUser, profile] = await Promise.all([getAuthUser(), getUserProfile()]);
  currentMessagingUserId = authUser?.id || null;
  if(authUser) await window.refreshDashboardUnreadMessageBadge?.(authUser);
  if(profile?.account_type === "dealer"){
    senderDisplayName = profile.dealership_name || "Dealership";
  }else{
    senderDisplayName = [profile?.name, profile?.surname].filter(Boolean).join(" ") || authUser?.email || "You";
  }
}catch(profileError){
  console.warn("Could not resolve message sender display name:", profileError);
}

await updatePresence({
isOnline:true
});

initCRMControls();

/* Read + consume the CRM "Message Lead"
hand-off BEFORE the first load so the
canonical-conversation rescue inside
loadMessages() can use it. Kept in module
state (pendingCrmHandoff) for retries. */

let crmLead = null;
let requestedConversation = null;

try{

crmLead =
JSON.parse(
sessionStorage.getItem(
"crmConversationLead"
) || "null"
);

}catch(parseError){

crmLead = null;

}

pendingCrmHandoff = crmLead;

try{
  requestedConversation = JSON.parse(sessionStorage.getItem("hufaOpenConversation") || "null");
}catch(error){
  requestedConversation = null;
}
if(requestedConversation) sessionStorage.removeItem("hufaOpenConversation");

if(crmLead){

sessionStorage.removeItem(
"crmConversationLead"
);

}

await loadMessages();

if(requestedConversation?.vehicle_id && requestedConversation?.other_user_id){
  const requestedIndex = (window.currentConversations || []).findIndex(c =>
    String(c.latest?.vehicle_id) === String(requestedConversation.vehicle_id) &&
    String(c.otherUser) === String(requestedConversation.other_user_id)
  );
  if(requestedIndex >= 0){
    openConversation(requestedIndex);
  }else{
    toast("That conversation could not be found. It may not have any messages yet.");
  }
}

if(crmLead){

/* CRM "Message Lead" hand-off: locate THIS lead's
   conversation in the loaded inbox and open it with
   the EXISTING openConversation(index) — the same
   function the "Open Chat" list button uses.

   Why an awaited re-check loop instead of a single
   check: openConversation() needs the rendered
   conversation-${index} panels, which only exist
   after loadMessages() completes; and a documented
   transient in this app (getAuthUser() resolving
   late) can make an early getInboxConversations()
   return [] and render the empty state WITHOUT
   assigning window.currentConversations. So on a
   miss we explicitly await a fresh loadMessages()
   — bounded, not indefinite — and on final miss we
   show the dealer a clear inline error instead of
   stranding them on the silent empty state. */

let checkRound = 0;

const maxCheckRounds = 10;

const findLeadConversationIndex = () => {

const conversations =
window.currentConversations || [];

/* Primary: exact buyer + vehicle pair
   (otherUser = buyer_id, latest.vehicle_id). */

if(crmLead.user_id){

const exact =
conversations.findIndex(c =>

String(c.latest?.vehicle_id) ===
String(crmLead.vehicle_id)

&&

String(c.otherUser) ===
String(crmLead.other_user_id || crmLead.user_id)

);

if(exact >= 0){
return exact;
}

}

/* Fallback: vehicle only (legacy behaviour). */

return conversations.findIndex(c =>

String(c.latest?.vehicle_id) ===
String(crmLead.vehicle_id)

);

};

while(checkRound < maxCheckRounds){

const index =
findLeadConversationIndex();

if(index >= 0){

/* EXISTING conversation-opening mechanism —
   identical to a manual "Open Chat" click. */

openConversation(index);

/* Hand-off consumed: stop the CRM rescue
   merge from re-applying this lead on every
   future loadMessages() run. */

pendingCrmHandoff = null;

break;

}

checkRound++;

if(checkRound < maxCheckRounds){

await loadMessages();

}

}

/* If still not found after the bounded rounds:
   leave a clear, visible message for the dealer
   instead of the generic empty state. Nothing is
   inserted anywhere. */

if(
pendingCrmHandoff &&
findLeadConversationIndex() < 0
){

const threadCol =
document.querySelector(
".msg-thread-col"
);

if(threadCol){

const notice =
document.createElement("div");

notice.className =
"msg-thread-card p-4";

notice.style.marginTop = "12px";

notice.innerHTML = `
<p style="font-weight:600;margin:0 0 4px 0;">
Could not open this lead's conversation
</p>
<p style="margin:0;font-size:13px;opacity:.75;">
The enquiry exists, but its conversation could
not be loaded. Please refresh the page or check
your connection, then try "Message Lead" again.
</p>
`;

threadCol.appendChild(notice);

}

console.error(
"Message Lead hand-off: conversation not found for lead identifiers",
crmLead
);

pendingCrmHandoff = null;

}

}

initRealtimeMessaging();

}

/* =========================================
CRM CONTROLS
========================================= */

function initCRMControls(){

const search =
document.getElementById(
"crmSearch"
);

if(search){

search.addEventListener(
"input",
e=>{

crmSearch =
e.target.value.toLowerCase();

updateSearchClearState();
clearTimeout(searchDebounceTimer);
searchDebounceTimer = setTimeout(()=>loadMessages(), 260);

}
);

search.addEventListener(
"keydown",
async (e)=>{

if(e.key === "Escape" && crmSearch){

e.preventDefault();

crmSearch = "";

search.value = "";

updateSearchClearState();

clearTimeout(searchDebounceTimer);
await loadMessages();

search.focus();

}

}
);

}

document
.querySelectorAll(
".crm-filter-btn"
)
.forEach(btn=>{

btn.addEventListener(
"click",
async ()=>{

document
.querySelectorAll(
".crm-filter-btn"
)
.forEach(b=>{

b.classList.remove(
"active"
);
b.setAttribute("aria-pressed", "false");

});

btn.classList.add(
"active"
);
btn.setAttribute("aria-pressed", "true");

crmFilter =
btn.dataset.filter;

await loadMessages();

}
);

});

}

/* =========================================
SEARCH CLEAR UX (PHASE 2)
Keeps the existing crmSearch value in sync
with the visible clear button.
========================================= */

function updateSearchClearState(){

const clearBtn =
document.getElementById(
"crmSearchClear"
);

if(!clearBtn){
return;
}

clearBtn.classList.toggle(
"hidden",
!crmSearch
);

}

window.clearMessagesSearch =
async function(){

crmSearch = "";

const search =
document.getElementById(
"crmSearch"
);

if(search){
search.value = "";
}

updateSearchClearState();

clearTimeout(searchDebounceTimer);
await loadMessages();

};

/* =========================================
REALTIME
========================================= */

function initRealtimeMessaging(){

if(realtimeChannel){

supabase.removeChannel(
realtimeChannel
);

}

let realtimeRefreshTimeout;
let realtimeUnreadCountRefreshPending = false;

realtimeChannel =
supabase
.channel("messages-realtime")
.on(
"postgres_changes",
{
event:"*",
schema:"public",
table:"messages"
},
async (payload)=>{

const messageRow = payload?.new || {};
if(payload?.eventType === "UPDATE" &&
   String(messageRow.receiver_id) === String(currentMessagingUserId) &&
   readUpdatesInFlight.has(messageConversationKey(messageRow.sender_id, messageRow.vehicle_id))){
  return;
}
if(payload?.eventType === "INSERT" &&
   String(messageRow.receiver_id) === String(currentMessagingUserId) &&
   messageRow.is_read === false && messageRow.id &&
   !observedIncomingMessageIds.has(String(messageRow.id))){
  observedIncomingMessageIds.add(String(messageRow.id));
  if(observedIncomingMessageIds.size > 500){
    observedIncomingMessageIds.delete(observedIncomingMessageIds.values().next().value);
  }
  window.adjustDashboardUnreadMessageBadge?.(1);
}

if(payload?.eventType === "UPDATE" && messageRow.id &&
   locallyHandledReadMessageIds.has(String(messageRow.id))){
  locallyHandledReadMessageIds.delete(String(messageRow.id));
  return;
}

if(payload?.eventType === "UPDATE" &&
   String(messageRow.receiver_id) === String(currentMessagingUserId)){
  realtimeUnreadCountRefreshPending = true;
}

if(payload?.eventType === "INSERT" &&
   String(payload.new?.sender_id) === String(currentMessagingUserId)){
  return;
}

clearTimeout(
realtimeRefreshTimeout
);

realtimeRefreshTimeout =
setTimeout(
async ()=>{

if(realtimeUnreadCountRefreshPending){
  realtimeUnreadCountRefreshPending = false;
  window.refreshDashboardUnreadMessageBadge?.();
}

await loadMessages(true);

},
150
);

}
)
.subscribe();

}

/* =========================================
LOAD CONVERSATIONS
========================================= */

function messageParticipantName(conversation){
  const profile = conversation?.otherProfile || {};
  const name = profile.account_type === "dealer"
    ? (profile.dealership_name || "Dealership")
    : [profile.name, profile.surname].filter(Boolean).join(" ");
  return name || "Buyer";
}

function messageParticipantInitials(conversation){
  const name = messageParticipantName(conversation);
  return name.split(/\s+/).filter(Boolean).slice(0, 2)
    .map(part => part.charAt(0).toUpperCase()).join("") || "B";
}

function captureActiveThreadScroll(){
  if(!activeConversation) return;
  const key = messageConversationKey(activeConversation.otherUserId, activeConversation.vehicleId);
  const panel = [...document.querySelectorAll('[id^="conversation-"]')]
    .find(element => !element.classList.contains("hidden"));
  const history = panel?.querySelector(".message-thread-shell");
  if(!history) return;
  const atBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
  threadScrollPositions.set(key, {top:history.scrollTop, atBottom});
}

function setMobileChatOpen(open){
  const page = document.querySelector(".msg-page");
  if(!page) return;
  page.classList.toggle("msg-mobile-chat-open", Boolean(open) && window.innerWidth <= 760);
}

window.backToConversations = function(){
  captureActiveThreadScroll();
  setMobileChatOpen(false);
  const activeRow = document.querySelector(".msg-row-active .msg-row-select");
  if(activeRow) activeRow.focus({preventScroll:true});
};

window.retryMessagesLoad = function(){
  return loadMessages();
};

async function loadMessages(isRealtime=false){

captureActiveThreadScroll();

const loadToken = ++loadSequence;

let conversations;
try{
  conversations = await getInboxConversations({throwOnError:true});
}catch(inboxError){
  if(loadToken !== loadSequence) return;
  console.error("Messages inbox could not be loaded:", inboxError);
  setMobileChatOpen(false);
  const box = document.getElementById("messagesContainer");
  if(box){
    box.innerHTML = `<div class="msg-error-state" role="alert"><strong>Messages couldn’t be loaded</strong><p>Check your connection, then try again.</p><button type="button" class="btn btn-dark btn-sm" onclick="retryMessagesLoad()">Try again</button></div>`;
  }
  return;
}

/* A newer load was started while this one
was in flight — discard this stale result */
if(loadToken !== loadSequence){
return;
}

/* =====================================
CRM LEAD CONVERSATION RESCUE

The dealer inbox is built ONLY from raw
messages rows. A lead's canonical
conversations row (created by the enquiry
flow with buyer_id/seller_id/vehicle_id)
can exist WITHOUT any visible messages
rows — in that case the inbox shows
nothing and the CRM "Message Lead" flow
could never find the conversation.

While a CRM lead hand-off is pending
(crmConversationLead), resolve the
canonical conversations row for the
lead's buyer + vehicle and merge it into
the list in the SAME shape as a normal
message group. Read-only: nothing is
inserted anywhere. The thread then loads
via the existing getConversationThread
and the existing reply box renders.
===================================== */

const crmHandoff =
pendingCrmHandoff;

if(
crmHandoff?.user_id &&
crmHandoff?.vehicle_id
){

const alreadyListed =
conversations.some(c =>

String(c.latest?.vehicle_id) ===
String(crmHandoff.vehicle_id)

&&

String(c.otherUser) ===
String(crmHandoff.other_user_id || crmHandoff.user_id)

);

if(!alreadyListed){

const authUser =
await getAuthUser();

if(loadToken !== loadSequence){
return;
}

if(authUser){

/* Canonical conversation row — the same
   record the enquiry flow creates and the
   exact identifier set (buyer_id +
   seller_id + vehicle_id) the messaging
   system already uses. Read-only. */

let conversationQuery = supabase
  .from("conversations")
  .select("id,buyer_id,seller_id,vehicle_id,created_at");

if(crmHandoff.conversation_id){
  conversationQuery = conversationQuery
    .eq("id", crmHandoff.conversation_id)
    .eq("buyer_id", authUser.id);
}else{
  conversationQuery = conversationQuery
    .eq("buyer_id", crmHandoff.user_id)
    .eq("seller_id", authUser.id)
    .eq("vehicle_id", crmHandoff.vehicle_id);
}

const { data:crmConversation } = await conversationQuery.maybeSingle();

if(loadToken !== loadSequence){
return;
}

if(crmConversation){

const { data:crmVehicle } =
await supabase
.from("vehicles")
.select("id,make,model,variant,year,price,image_url,images")
.eq("id", crmConversation.vehicle_id)
.maybeSingle();

if(loadToken !== loadSequence){
return;
}

conversations.push({

vehicle:
crmVehicle || {

make:"General",
model:"Conversation",
year:"",
price:0

},

messages:[],

latest:{

vehicle_id:
crmConversation.vehicle_id,

created_at:
crmConversation.created_at,

message:"",

phone:"",

is_read:true

},

unread:0,

otherUser:
String(authUser.id) === String(crmConversation.buyer_id)
  ? crmConversation.seller_id
  : crmConversation.buyer_id

});

}

}

}

}

/* CRM handoffs can add a canonical conversation that has no message rows,
   so it is not included in the inbox helper's participant profile lookup. */
const missingProfileIds = [...new Set(conversations
  .filter(conversation => !conversation.otherProfile && conversation.otherUser)
  .map(conversation => String(conversation.otherUser)))];
if(missingProfileIds.length){
  try{
    const { data:profiles, error:profileError } = await supabase
      .from("profiles")
      .select("id,name,surname,dealership_name,account_type,avatar_url")
      .in("id", missingProfileIds);
    if(profileError){
      console.warn("Could not load conversation participant profiles:", profileError);
    }else{
      const profileMap = new Map((profiles || []).map(profile => [String(profile.id), profile]));
      conversations = conversations.map(conversation => ({
        ...conversation,
        otherProfile:conversation.otherProfile || profileMap.get(String(conversation.otherUser)) || null
      }));
    }
  }catch(profileError){
    console.warn("Could not load conversation participant profiles:", profileError);
  }
}

/* =====================================
ATTACH PREFERENCES
===================================== */

const uniqueUsers = [

...new Set(
conversations.map(
c=>c.otherUser
)
)

];

const presenceList =
await Promise.all(

uniqueUsers.map(userId=>
getUserPresence(userId)
)

);

if(loadToken !== loadSequence){
return;
}

conversations =
conversations.map(c=>{

  const presence =
presenceList.find(
p => String(p?.user_id) === String(c.otherUser)
);

const pref =
conversationPrefs.find(p=>

p.other_user_id ===
c.otherUser

&&

String(p.vehicle_id) ===
String(c.latest?.vehicle_id)

);

return {

...c,

isPinned:
pref?.is_pinned || false,

isArchived:
pref?.is_archived || false,

isOnline:
presence?.is_online || false,

isTyping:
presence?.is_typing || false,

lastSeen:
presence?.last_seen || null

};

});

/* =====================================
SEARCH FILTER
===================================== */

conversations =
conversations.filter(c=>{

if(c.isArchived){
return false;
}

const text = `
${messageParticipantName(c)}
${c.vehicle?.make || ""}
${c.vehicle?.model || ""}
${c.latest?.message || ""}
`
.toLowerCase();

const leadScore =
getLeadScore(c);

/* SEARCH */
if(
crmSearch &&
!text.includes(crmSearch)
){
return false;
}

/* FILTERS */
if(
crmFilter === "unread" &&
c.unread <= 0
){
return false;
}

if(
crmFilter === "hot" &&
leadScore < 90
){
return false;
}

if(
crmFilter === "pinned" &&
!c.isPinned
){
return false;
}

return true;

});

/* =====================================
CRM SORTING
===================================== */

conversations =
conversations.sort((a,b)=>{

if(a.isPinned && !b.isPinned) return -1;
if(!a.isPinned && b.isPinned) return 1;
const timeA = new Date(a.latest?.created_at || 0).getTime();
const timeB = new Date(b.latest?.created_at || 0).getTime();
if(timeA !== timeB) return timeB - timeA;
return 0;

});

const box =
document.getElementById(
"messagesContainer"
);

if(!box){
return;
}

captureActiveThreadScroll();

if(!conversations.length){
setMobileChatOpen(false);

const isFiltered =
Boolean(crmSearch) ||
crmFilter !== "all";

box.innerHTML = `
<div class="msg-workspace-grid">

<div class="msg-list">

<div class="msg-row msg-empty-state">

${
isFiltered
? `

<div class="msg-empty-icon msg-empty-icon-search">
🔍
</div>

<p class="msg-empty-title">No matching conversations</p>

<p class="msg-empty-sub">No conversations match your current search or filter.</p>

<button
onclick="clearMessagesSearch()"
class="btn btn-dark btn-sm"
>
Clear Search
</button>

`
: `

<div class="msg-empty-icon">
💬
</div>

<p class="msg-empty-title">No conversations yet</p>

<p class="msg-empty-sub">Buyer enquiries about your vehicles will appear here.</p>

`
}

</div>

</div>

<div class="msg-thread-col">

<div class="msg-thread-card msg-thread-placeholder">

<div class="msg-chat-header">

<div class="msg-avatar msg-avatar-idle">HU</div>

<div class="min-w-0">

<p class="msg-chat-title">No active conversation</p>

<p class="msg-chat-sub">Once buyers start messaging you, select a conversation to reply.</p>

</div>

</div>

</div>

</div>

</div>
`;


return;


}



/* =========================================
CONVERSATION LIST (COMPACT ROWS) + THREAD COLUMN
Purely presentational rebuild of loadMessages()
output. All ids, handlers, filtering, sorting and
preserve-open-thread behaviour are unchanged.
========================================= */

const listHtml =
conversations.map((c,index)=>{

const buyerName = messageParticipantName(c);
const buyerAvatar = c.otherProfile?.avatar_url || "";
const vehicleTitle = [c.vehicle?.make, c.vehicle?.model].filter(Boolean).join(" ") || "Vehicle details unavailable";
const vehicleImage = getMessageVehicleImage(c.vehicle);

return `
<article class="
message-conversation-card
msg-row
${c.unread > 0 ? 'message-unread-card' : ''}
" data-conversation-index="${index}">

<button type="button" class="msg-row-select" onclick="openConversation(${index})" aria-label="Open conversation with ${escapeMessageHtml(buyerName)} about ${escapeMessageHtml(vehicleTitle)}">

<div class="msg-row-top">

${buyerAvatar
  ? `<img class="msg-avatar msg-row-avatar" src="${escapeMessageHtml(buyerAvatar)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'msg-avatar msg-row-avatar msg-row-avatar-fallback',textContent:'${escapeMessageHtml(messageParticipantInitials(c))}'}))">`
  : `<span class="msg-avatar msg-row-avatar msg-row-avatar-fallback" aria-hidden="true">${escapeMessageHtml(messageParticipantInitials(c))}</span>`}

<span class="msg-row-buyer">
  <span class="msg-row-title">${escapeMessageHtml(buyerName)}</span>
  <span class="msg-row-meta">${escapeMessageHtml(c.vehicle?.year || "")} ${c.vehicle?.year ? "·" : ""} ${c.vehicle?.price != null ? `R ${Number(c.vehicle.price).toLocaleString("en-ZA")}` : ""}</span>
</span>

<span class="msg-row-status ${c.unread > 0 ? 'msg-row-status-unread' : 'msg-row-status-read'}">
${c.unread > 0
? `<span class="msg-row-status-dot"></span>
<span class="msg-row-status-text">Unread</span>
<span class="message-unread-badge msg-row-badge">
${c.unread}
</span>`
: `<span class="msg-row-status-text">Read</span>`
}
</span>

</div>

<div class="msg-row-vehicle">
  ${vehicleImage
    ? `<img class="msg-row-vehicle-image" src="${escapeMessageHtml(vehicleImage)}" alt="" loading="lazy" onerror="this.classList.add('msg-vehicle-image-unavailable');this.removeAttribute('src')">`
    : `<span class="msg-row-vehicle-image msg-row-vehicle-fallback" aria-hidden="true">Vehicle</span>`}
  <span class="msg-row-vehicle-title">${escapeMessageHtml(vehicleTitle)}${c.vehicle?.year ? ` · ${escapeMessageHtml(c.vehicle.year)}` : ""}</span>
</div>

<span class="msg-row-preview">${escapeMessageHtml(c.latest?.message || "No messages yet")}</span>

<span class="msg-row-bottom">
  <span class="msg-row-time">${c.latest?.created_at ? formatSATime(c.latest.created_at) : "New conversation"}</span>
  ${c.isPinned ? `<span class="msg-row-pin">Pinned</span>` : ""}
</span>
</button>

<details class="msg-row-menu">
  <summary aria-label="Conversation actions" title="Conversation actions">•••</summary>
  <div class="msg-row-menu-panel" role="group" aria-label="Conversation actions">
    <button type="button" data-action="read" onclick="event.stopPropagation();toggleConversationRead(${index})">${c.unread > 0 ? "Mark Read" : "Mark Unread"}</button>
    <button type="button" data-phone="${escapeMessageHtml(c.latest?.phone || "")}" onclick="event.stopPropagation();replyWhatsapp(this.dataset.phone)">WhatsApp</button>
    <button type="button" onclick="event.stopPropagation();toggleConversationPin(${index})">${c.isPinned ? "Unpin conversation" : "Pin conversation"}</button>
    <button type="button" class="msg-menu-delete" onclick="event.stopPropagation();deleteConversation(${index})">Delete conversation</button>
  </div>
</details>

</article>
`;

}).join("");

const threadsHtml =
conversations.map((c,index)=>`

<div
id="conversation-${index}"
class="hidden msg-thread-panel"
></div>

`).join("");

box.innerHTML = `
<div class="msg-workspace-grid">

<div class="msg-list">

${listHtml}

</div>

<div class="msg-thread-col">

<div class="msg-thread-card msg-thread-placeholder">

<div class="msg-chat-header">

<div class="msg-avatar msg-avatar-idle">HU</div>

<div class="min-w-0">

<p class="msg-chat-title">Select a conversation</p>

<p class="msg-chat-sub">Choose a buyer conversation from the list to view its full message history.</p>

</div>

</div>

<div class="msg-chat-body msg-chat-body-empty">

<div class="space-y-3 w-full max-w-sm">

<div class="skeleton-shimmer h-10 w-2/3 rounded-2xl"></div>

<div class="skeleton-shimmer h-10 w-1/2 rounded-2xl ml-auto"></div>

<div class="skeleton-shimmer h-10 w-3/5 rounded-2xl"></div>

</div>

</div>

</div>

${threadsHtml}

</div>

</div>
`;

window.currentConversations =
conversations;

/* =====================================
PRESERVE OPEN THREAD
Re-open the currently active conversation
after any list refresh (realtime OR manual
actions like mark read/unpin/send reply)
so the open chat is never collapsed.
===================================== */

if(activeConversation){

const conversationIndex =
conversations.findIndex(c=>

String(c.latest?.vehicle_id) ===
String(activeConversation.vehicleId)

&&

String(c.otherUser) ===
String(activeConversation.otherUserId)

);

if(conversationIndex >= 0){

requestAnimationFrame(()=>{

openConversation(
conversationIndex,
true
);

});

}

}

}

/* =========================================
CRM HELPERS
========================================= */
function formatSATime(date){

if(!date){
return "";
}

const now =
new Date();

const saDate =
new Date(
new Date(date).toLocaleString(
'en-US',
{
timeZone:'Africa/Johannesburg'
}
)
);

const diffMs =
now - saDate;

const diffMinutes =
Math.floor(
diffMs / 60000
);

const diffHours =
Math.floor(
diffMinutes / 60
);

const diffDays =
Math.floor(
diffHours / 24
);

/* =====================================
JUST NOW
===================================== */

if(diffMinutes < 1){
return "Just now";
}

/* =====================================
MINUTES
===================================== */

if(diffMinutes < 60){

return `${diffMinutes} min${diffMinutes !== 1 ? 's' : ''} ago`;

}

/* =====================================
HOURS
===================================== */

if(diffHours < 24){

return `${diffHours} hour${diffHours !== 1 ? 's' : ''} ago`;

}

/* =====================================
YESTERDAY
===================================== */

if(diffDays === 1){

return `Yesterday • ${
new Intl.DateTimeFormat(
'en-ZA',
{
timeZone:'Africa/Johannesburg',
hour:'2-digit',
minute:'2-digit',
hour12:false
}
).format(new Date(date))
}`;

}

/* =====================================
WITHIN WEEK
===================================== */

if(diffDays < 7){

return new Intl.DateTimeFormat(
'en-ZA',
{
timeZone:'Africa/Johannesburg',
weekday:'long',
hour:'2-digit',
minute:'2-digit',
hour12:false
}
).format(new Date(date));

}

/* =====================================
FULL DATE
===================================== */

return new Intl.DateTimeFormat(
'en-ZA',
{
timeZone:'Africa/Johannesburg',

day:'2-digit',
month:'short',
year:'numeric',

hour:'2-digit',
minute:'2-digit',

hour12:false
}
).format(new Date(date));

}

function escapeMessageHtml(value){
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", "\"":"&quot;", "'":"&#39;"
  })[char]);
}

function getMessageVehicleImage(vehicle){
  let images = vehicle?.images;
  if(typeof images === "string"){
    try{ images = JSON.parse(images); }catch(error){ images = []; }
  }
  return vehicle?.image_url || (Array.isArray(images) ? images[0] : "") || "";
}

function messageConversationKey(otherUserId, vehicleId){
  return `${String(otherUserId)}_${String(vehicleId)}`;
}

function renderPendingMessage(item){
  const failed = item.status === "failed";
  return `<div id="optimistic-message-${item.clientId}" class="message-bubble message-sent msg-optimistic-message" data-client-message-id="${item.clientId}">
    <div class="message-bubble-text">${escapeMessageHtml(item.text)}</div>
    <div class="message-bubble-footer">
      <div class="message-bubble-time">${escapeMessageHtml(formatSATime(item.created_at))}</div>
      <div class="message-status ${failed ? "msg-send-failed" : "msg-send-pending"}">
        ${failed ? `Failed to send <button type="button" class="msg-retry-send" onclick="retryOptimisticMessage('${item.clientId}')">Retry</button>` : "Sending…"}
      </div>
    </div>
  </div>`;
}

function pendingMessagesFor(otherUserId, vehicleId){
  return pendingMessagesByConversation.get(messageConversationKey(otherUserId, vehicleId)) || [];
}

function getLeadScore(conversation){

let score = 0;

if(conversation.unread > 0){
score += 50;
}

const latestDate =
conversation.latest?.created_at
? new Date(
conversation.latest.created_at
).getTime()
: 0;

const now = Date.now();

const diffHours =
(now - latestDate)
/
(1000 * 60 * 60);

if(diffHours < 2){
score += 35;
}
else if(diffHours < 24){
score += 20;
}

const latestMessage =
String(
conversation.latest?.message || ""
).toLowerCase();

if(
latestMessage.includes("finance") ||
latestMessage.includes("cash") ||
latestMessage.includes("buy") ||
latestMessage.includes("available")
){
score += 25;
}

return score;

}

function getLeadLabel(score){

if(score >= 90){

return {
label:"Hot Lead",
className:"crm-hot"
};

}

if(score >= 55){

return {
label:"Active Buyer",
className:"crm-warm"
};

}

return {
label:"General Inquiry",
className:"crm-cold"
};

}

window.toggleConversationRead =
async function(index){

const conversation =
window.currentConversations[index];

if(!conversation){
return;
}

/* Obtain the authenticated user through the SAME auth helper the
   rest of the messaging pipeline already uses (getInboxConversations,
   markConversationRead, getConversationThread, etc. all call
   getAuthUser(), which returns the established, cached session for the
   logged-in user).

   Using a raw supabase.auth.getUser() here was the actual failure:
   that fresh look-up returned no user in this run (the log "
   toggleConversationRead aborted: no authenticated user" fired) even
   though the user was plainly logged in and getInboxConversations had
   just rendered their conversations via getAuthUser(). That aborted the
   handler before the Supabase UPDATE could ever run, so the read-state
   never changed. Switching to getAuthUser() returns the same valid
   user.id the inbox was built from, so Mark Read / Mark Unread reach
   the database. */
const user =
await getAuthUser();

if(!user){
console.error(
"[messages] toggleConversationRead aborted: no authenticated user"
);
return;
}

const vehicleId =
conversation.latest?.vehicle_id;

const otherUser =
conversation.otherUser;
const readUpdateKey = messageConversationKey(otherUser, vehicleId);
if(readUpdatesInFlight.has(readUpdateKey)) return;
readUpdatesInFlight.add(readUpdateKey);
const markingRead = conversation.unread > 0;
const priorUnreadCount = Number(conversation.unread) || 0;
const localUnreadMessages = (conversation.messages || []).filter(message =>
  String(message.receiver_id) === String(user.id) && !message.is_read
);
let optimisticReadApplied = false;

function syncReadUi(){
  conversation.unread = Math.max(0, conversation.unread || 0);
  const row = document.querySelector(`.msg-row[data-conversation-index="${index}"]`);
  if(row){
    row.classList.toggle("message-unread-card", conversation.unread > 0);
    const status = row.querySelector(".msg-row-status");
    if(status){
      status.className = `msg-row-status ${conversation.unread > 0 ? "msg-row-status-unread" : "msg-row-status-read"}`;
      status.innerHTML = conversation.unread > 0
        ? `<span class="msg-row-status-dot"></span><span class="msg-row-status-text">Unread</span><span class="message-unread-badge msg-row-badge">${conversation.unread}</span>`
        : `<span class="msg-row-status-dot"></span><span class="msg-row-status-text">Read</span>`;
    }
    const action = row.querySelector('[data-action="read"]');
    if(action) action.textContent = conversation.unread > 0 ? "Mark Read" : "Mark Unread";
    const threadAction = document.querySelector(`#conversation-${index} [data-action="read"]`);
    if(threadAction) threadAction.textContent = conversation.unread > 0 ? "Mark Read" : "Mark Unread";
    if(crmFilter === "unread" && conversation.unread <= 0) row.classList.add("hidden");
  }
  const threadPanel = document.getElementById(`conversation-${index}`);
  if(threadPanel){
    threadPanel.querySelectorAll(".message-unread-divider").forEach(divider=>divider.remove());
    if(conversation.unread > 0){
      const firstUnread = (conversation.messages || []).find(message =>
        String(message.receiver_id) === String(user.id) && !message.is_read
      );
      const messageNode = firstUnread?.id
        ? threadPanel.querySelector(`[data-message-id="${firstUnread.id}"]`)
        : null;
      if(messageNode){
        messageNode.insertAdjacentHTML("beforebegin", '<div class="message-unread-divider"><span>Unread Messages</span></div>');
      }
    }
  }
}

if(markingRead){
  localUnreadMessages.forEach(message => { message.is_read = true; });
  localUnreadMessages.forEach(message => {
    if(message.id) locallyHandledReadMessageIds.add(String(message.id));
  });
  conversation.unread = 0;
  window.adjustDashboardUnreadMessageBadge?.(-priorUnreadCount);
  syncReadUi();
  optimisticReadApplied = true;
}

/* Root cause of the "Mark Read does nothing" bug:
the api.js markConversationRead() / markMessageNotificationsRead()
wrappers discard the Supabase result and error (they `await` the
update and return nothing), so a failed / empty update was silently
swallowed AND — because this handler had no try/finally — any thrown
write aborted before `loadMessages()`, leaving the UI permanently
frozen on the old unread state.

We persist read/unread using the SAME is_read field and the SAME
query semantics (matching the mark-unread path that already writes
directly from this file), but the write is now awaited and its error
is surfaced. `finally` guarantees `loadMessages()` always re-renders
the list from the real persisted conversation state. */
try{

/* =====================================
CONFIRM THE LIVE SESSION BEFORE WRITE

getAuthUser()/getUser() can report a user
while the JWT attached to REST requests is
expired — PostgREST then evaluates the
UPDATE as "anon", RLS filters every row,
and the database returns success with 0
changed rows. This is the same pitfall
documented on createVehicleInterest() in
js/api.js. Refresh the session when it is
expired / expiring within 60s so the
UPDATE carries a valid authenticated JWT.
===================================== */

let { data:writeSession } =
await supabase.auth.getSession();

if(!writeSession?.session){
throw new Error("SESSION_REQUIRED");
}

const writeExpiresAtMs =
writeSession.session.expires_at
? writeSession.session.expires_at * 1000
: null;

if(
writeExpiresAtMs &&
Date.now() > writeExpiresAtMs - 60000
){

const { data:refreshedSession } =
await supabase.auth.refreshSession();

if(!refreshedSession?.session){
throw new Error("SESSION_REFRESH_FAILED");
}

writeSession = refreshedSession;

}

if(markingRead){

/* MARK AS READ — all incoming messages for this
conversation (incoming message → current user). */
/* Write WITH .select("id") so PostgREST returns
the rows it actually updated — a silent 0-row
match can then be detected instead of trusted. */
const { data:readRows, error:readError } =
await supabase
.from("messages")
.update({
is_read:true
})
.eq("vehicle_id", vehicleId)
.eq("sender_id", otherUser)
.eq("receiver_id", user.id)
.eq("is_read", false)
.select("id");

if(readError){
throw readError;
}

const confirmedIds = new Set((readRows || []).map(row => String(row.id)));
if(priorUnreadCount > 0 && confirmedIds.size === 0){
  throw new Error("MARK_READ_DID_NOT_PERSIST");
}
localUnreadMessages.forEach(message => {
  if(!confirmedIds.has(String(message.id))) message.is_read = false;
  if(!confirmedIds.has(String(message.id))) locallyHandledReadMessageIds.delete(String(message.id));
});
confirmedIds.forEach(id => {
  locallyHandledReadMessageIds.add(id);
  setTimeout(()=>locallyHandledReadMessageIds.delete(id), 3000);
});
const confirmedCount = confirmedIds.size;
conversation.unread = Math.max(0, priorUnreadCount - confirmedCount);
if(priorUnreadCount !== confirmedCount){
  window.adjustDashboardUnreadMessageBadge?.(priorUnreadCount - confirmedCount);
}
syncReadUi();

}else{

/* MARK AS UNREAD — latest incoming message */
const { data:latestMsg, error:selError } =
await supabase
.from("messages")
.select("id")
.eq("vehicle_id", vehicleId)
.eq("sender_id", otherUser)
.eq("receiver_id", user.id)
.order("created_at", {
ascending:false
})
.limit(1)
.maybeSingle();

if(selError){
throw selError;
}

if(latestMsg?.id){

locallyHandledReadMessageIds.add(String(latestMsg.id));

const { data:unreadRows, error:unreadError } =
await supabase
.from("messages")
.update({
is_read:false
})
.eq("id", latestMsg.id)
.select("id");

if(unreadError){
throw unreadError;
}

/* VERIFY PERSISTENCE — confirm the message is
now actually unread in the database. */
const { data:unreadVerify, error:unreadVerifyError } =
await supabase
.from("messages")
.select("id, is_read")
.eq("id", latestMsg.id)
.maybeSingle();

if(unreadVerifyError){
throw unreadVerifyError;
}

if(!unreadVerify?.id || unreadVerify.is_read !== false){

console.error(
"[messages] Mark Unread did NOT persist:",
{
vehicleId,
otherUser,
matchedRows: unreadRows?.length || 0,
messageId: latestMsg.id
}
);

throw new Error("MARK_UNREAD_DID_NOT_PERSIST");

}

window.adjustDashboardUnreadMessageBadge?.(1);
conversation.unread = 1;
const unreadMessage = (conversation.messages || []).find(message => String(message.id) === String(latestMsg.id));
if(unreadMessage) unreadMessage.is_read = false;
setTimeout(()=>locallyHandledReadMessageIds.delete(String(latestMsg.id)), 3000);
syncReadUi();

}

}

}catch(err){

if(optimisticReadApplied){
  localUnreadMessages.forEach(message => { message.is_read = false; });
  localUnreadMessages.forEach(message => locallyHandledReadMessageIds.delete(String(message.id)));
  conversation.unread = priorUnreadCount;
  window.adjustDashboardUnreadMessageBadge?.(priorUnreadCount);
  syncReadUi();
}

/* Never silently continue on failure — surface the actual
error, identifiers and PostgREST code/hint so the exact
point of failure (auth, RLS or query) is diagnosable. */
console.error(
"[messages] toggleConversationRead failed",
{
vehicleId,
otherUser,
receiverId: user.id,
code: err?.code || null,
detail: err?.detail || null,
hint: err?.hint || null,
message: err?.message || String(err)
}
);

/* A read-state change that fails must never look
like a no-op click — tell the user explicitly. */
toast(
"Could not update read state" +
(err?.code ? ` (${err.code})` : "") +
": " +
(err?.message || "unknown error")
);

}finally{
readUpdatesInFlight.delete(readUpdateKey);

/* Mark Read already patched the open inbox and shared badge in place.
   Mark Unread still reloads so its latest-message state is re-read. */
if(!markingRead) await loadMessages();

}

};

/* =========================================
PIN / UNPIN CONVERSATION
Uses the existing pinConversation /
unpinConversation API functions and refreshes
the local preferences so the Pinned filter,
sorting and row badge stay in sync.
========================================= */

window.toggleConversationPin =
async function(index){

const conversation =
window.currentConversations[index];

if(!conversation){
return;
}

try{

if(conversation.isPinned){

await unpinConversation({

vehicleId:
conversation.latest.vehicle_id,

otherUserId:
conversation.otherUser

});

}else{

await pinConversation({

vehicleId:
conversation.latest.vehicle_id,

otherUserId:
conversation.otherUser

});

}

/* Re-read preferences so isPinned flags
are authoritative before re-rendering */

conversationPrefs =
await getConversationPreferences();

await loadMessages();

}
catch(error){

/* Keep the conversation visible and the
current state intact on failure */

console.error(
"Pin/unpin conversation failed:",
error
);

alert(
"Failed to update pin status"
);

}

};

window.replyWhatsapp = function(phone){

if(!phone){

alert("No phone number available");
return;

}

const cleaned =
String(phone)
.replace(/\D/g,"");

window.open(
`https://wa.me/${cleaned}`,
"_blank"
);

};

/* =========================================
OPEN THREAD
========================================= */

/* =========================================
SELECTED ROW STATE (PHASE 2)
Highlights the conversation row matching the
currently open thread. Purely presentational.
========================================= */

function markSelectedRow(selectedIndex){

document
.querySelectorAll(
".msg-list .msg-row"
)
.forEach((row,rowIndex)=>{

row.classList.toggle(
"msg-row-active",
rowIndex === selectedIndex
);

});

}

function syncConversationUnreadRow(conversation){
  const index = (window.currentConversations || []).indexOf(conversation);
  if(index < 0) return;
  const row = document.querySelector(`.msg-row[data-conversation-index="${index}"]`);
  if(!row) return;
  const unread = Number(conversation.unread) || 0;
  row.classList.toggle("message-unread-card", unread > 0);
  const status = row.querySelector(".msg-row-status");
  if(status){
    status.className = `msg-row-status ${unread > 0 ? "msg-row-status-unread" : "msg-row-status-read"}`;
    status.innerHTML = unread > 0
      ? `<span class="msg-row-status-dot"></span><span class="msg-row-status-text">Unread</span><span class="message-unread-badge msg-row-badge">${unread}</span>`
      : `<span class="msg-row-status-dot"></span><span class="msg-row-status-text">Read</span>`;
  }
  const action = row.querySelector('[data-action="read"]');
  if(action) action.textContent = unread > 0 ? "Mark Read" : "Mark Unread";
  const threadAction = document.querySelector(`#conversation-${index} [data-action="read"]`);
  if(threadAction) threadAction.textContent = unread > 0 ? "Mark Read" : "Mark Unread";
  if(crmFilter === "unread" && unread <= 0) row.classList.add("hidden");
}

async function markIncomingMessagesReadOnOpen(conversation, thread){
  const user = currentMessagingUserId
    ? { id:currentMessagingUserId }
    : await getAuthUser();
  if(!user || !conversation) return false;
  conversation.messages = thread || conversation.messages || [];

  const unreadIds = (thread || [])
    .filter(message =>
      String(message.receiver_id) === String(user.id) &&
      !message.is_read &&
      message.id
    )
    .map(message => message.id);
  if(!unreadIds.length) return true;

  const vehicleId = conversation.latest?.vehicle_id || "general";
  const key = messageConversationKey(conversation.otherUser, vehicleId);
  if(readUpdatesInFlight.has(key)) return false;
  readUpdatesInFlight.add(key);

  const updatedSet = new Set(unreadIds.map(String));
  (thread || []).forEach(message => {
    if(updatedSet.has(String(message.id))) message.is_read = true;
  });
  conversation.unread = Math.max(0, (conversation.unread || 0) - unreadIds.length);
  syncConversationUnreadRow(conversation);
  window.adjustDashboardUnreadMessageBadge?.(-unreadIds.length);
  unreadIds.forEach(id => locallyHandledReadMessageIds.add(String(id)));

  try{
    const { data:updatedRows, error } = await supabase
      .from("messages")
      .update({ is_read:true })
      .eq("receiver_id", user.id)
      .in("id", unreadIds)
      .select("id");

    const updatedIds = new Set((updatedRows || []).map(row => String(row.id)));
    const allUpdated = !error && unreadIds.every(id => updatedIds.has(String(id)));
    if(!allUpdated){
      console.error("Could not mark opened conversation read:", {
        vehicleId:conversation.latest.vehicle_id,
        otherUser:conversation.otherUser,
        receiverId:user.id,
        requestedIds:unreadIds,
        updatedIds:[...updatedIds],
        error:error || null
      });
    }

    const missedIds = unreadIds.filter(id => !updatedIds.has(String(id)));
    if(missedIds.length){
      missedIds.forEach(id => {
        const message = (thread || []).find(item => String(item.id) === String(id));
        if(message) message.is_read = false;
        locallyHandledReadMessageIds.delete(String(id));
      });
      conversation.unread = (conversation.unread || 0) + missedIds.length;
      syncConversationUnreadRow(conversation);
      window.adjustDashboardUnreadMessageBadge?.(missedIds.length);
      toast("Some messages could not be marked as read. Please try again.");
    }
    unreadIds.forEach(id => setTimeout(()=>locallyHandledReadMessageIds.delete(String(id)), 3000));
    return allUpdated;
  }catch(error){
    (thread || []).forEach(message => {
      if(updatedSet.has(String(message.id))) message.is_read = false;
    });
    conversation.unread = (conversation.unread || 0) + unreadIds.length;
    syncConversationUnreadRow(conversation);
    window.adjustDashboardUnreadMessageBadge?.(unreadIds.length);
    unreadIds.forEach(id => locallyHandledReadMessageIds.delete(String(id)));
    console.error("Could not mark opened conversation read:", error);
    toast("Could not mark messages as read. They may still appear unread.");
    return false;
  }finally{
    readUpdatesInFlight.delete(key);
  }
}

window.openConversation =
async function(index, preserve=false){

if(
threadLoading &&
!preserve
){
return;
}

threadLoading = true;

try{

const conversation =
window.currentConversations[index];

if(!conversation){
return;
}

if(!preserve && activeConversation &&
   (String(activeConversation.otherUserId) !== String(conversation.otherUser) ||
    String(activeConversation.vehicleId) !== String(conversation.latest?.vehicle_id))){
  captureActiveThreadScroll();
}

activeConversation = {

vehicleId:
conversation.latest?.vehicle_id,

otherUserId:
conversation.otherUser

};

const threadBox =
document.getElementById(
`conversation-${index}`
);

if(!threadBox){
return;
}

const visible =
!threadBox.classList.contains(
"hidden"
);

if(!preserve){

document
.querySelectorAll(
'[id^="conversation-"]'
)
.forEach(el=>{

el.classList.add("hidden");

});

markSelectedRow(-1);

if(visible){
setMobileChatOpen(true);
return;
}

}

markSelectedRow(index);
setMobileChatOpen(true);

threadBox.classList.remove(
"hidden"
);

threadBox.innerHTML = renderThreadSkeleton();

let thread;
try{
  thread = await getConversationThread({
    vehicleId:conversation.latest.vehicle_id,
    otherUserId:conversation.otherUser,
    throwOnError:true
  });
}catch(threadError){
  console.error("Conversation history could not be loaded:", threadError);
  threadBox.innerHTML = `<div class="msg-thread-card msg-thread-error" role="alert"><p><strong>Conversation history couldn’t be loaded.</strong></p><p>Check your connection and try again.</p><button type="button" class="btn btn-dark btn-sm" onclick="openConversation(${index}, true)">Try again</button></div>`;
  return;
}

const pendingKey = messageConversationKey(conversation.otherUser, conversation.latest.vehicle_id);
const pendingForThread = pendingMessagesFor(conversation.otherUser, conversation.latest.vehicle_id);
if(pendingForThread.length && currentMessagingUserId){
  const remainingPending = pendingForThread.filter(pending =>
    !thread.some(message =>
      String(message.sender_id) === String(currentMessagingUserId) &&
      String(message.message || "") === String(pending.text) &&
      Math.abs(new Date(message.created_at || 0).getTime() - new Date(pending.created_at).getTime()) < 120000
    )
  );
  if(remainingPending.length) pendingMessagesByConversation.set(pendingKey, remainingPending);
  else pendingMessagesByConversation.delete(pendingKey);
}

const attachments =
await getMessageAttachments(

thread.map(m=>m.id)

);

if(!conversation.otherProfile){
  try{
    const { data:partnerProfile } = await supabase
      .from("profiles")
      .select("id,name,surname,dealership_name,account_type,avatar_url")
      .eq("id", conversation.otherUser)
      .maybeSingle();
    conversation.otherProfile = partnerProfile || null;
  }catch(error){
    console.warn("Could not load conversation participant profile:", error);
  }
}
const conversationPartnerName = messageParticipantName(conversation);
const conversationPartnerAvatar = conversation.otherProfile?.avatar_url || "";
const initialUnreadMessage = !preserve
  ? thread.find(message => String(message.receiver_id) === String(currentMessagingUserId) && !message.is_read)
  : null;

/* Only persist read-state on a genuine user
open — NOT on preserve-reopens after list
refreshes (those already had it marked,
and re-calling would duplicate API calls
and re-trigger realtime refreshes) */
threadBox.innerHTML = `
<div class="msg-thread-card msg-thread-active">

<aside class="msg-vehicle-preview">
${getMessageVehicleImage(conversation.vehicle)
  ? `<img class="msg-vehicle-preview-image" src="${escapeMessageHtml(getMessageVehicleImage(conversation.vehicle))}" alt="${escapeMessageHtml([conversation.vehicle?.make, conversation.vehicle?.model].filter(Boolean).join(" "))}" onerror="this.classList.add('msg-vehicle-image-unavailable');this.removeAttribute('src')">`
  : `<div class="msg-vehicle-preview-image msg-vehicle-image-unavailable" role="img" aria-label="Vehicle image unavailable">Image unavailable</div>`}
<div class="msg-vehicle-preview-details">
<p class="msg-vehicle-preview-title">${escapeMessageHtml([conversation.vehicle?.make, conversation.vehicle?.model].filter(Boolean).join(" ") || "Vehicle unavailable")}</p>
<p>${escapeMessageHtml([conversation.vehicle?.year, conversation.vehicle?.variant].filter(Boolean).join(" · ") || "Vehicle details unavailable")}</p>
<p class="msg-vehicle-preview-price">${conversation.vehicle?.price != null ? `R ${Number(conversation.vehicle.price).toLocaleString()}` : "Price unavailable"}</p>
${conversation.vehicle?.id ? `<a class="btn btn-dark btn-sm" data-link href="/vehicle/${encodeURIComponent(conversation.vehicle.id)}">View Vehicle</a>` : ""}
</div>
</aside>

<div class="msg-chat-header">

<button type="button" class="msg-back-button" onclick="backToConversations()" aria-label="Back to conversations">‹ <span>Conversations</span></button>

${conversationPartnerAvatar
  ? `<img class="msg-avatar msg-header-avatar" src="${escapeMessageHtml(conversationPartnerAvatar)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'msg-avatar msg-header-avatar',textContent:'${escapeMessageHtml(messageParticipantInitials(conversation))}'}))">`
  : `<span class="msg-avatar msg-header-avatar" aria-hidden="true">${escapeMessageHtml(messageParticipantInitials(conversation))}</span>`}

<div class="min-w-0">

<p class="msg-chat-title">${escapeMessageHtml(conversationPartnerName)}</p>

<p class="msg-chat-sub">
${conversation.vehicle?.year || ""}
 • 
R ${Number(conversation.vehicle?.price || 0).toLocaleString()}
${conversation.isTyping ? " • typing…" : ""}
</p>

</div>

<div class="msg-chat-header-actions">

<button
data-phone="${escapeMessageHtml(conversation.latest?.phone || "")}"
onclick="replyWhatsapp(this.dataset.phone)"
class="btn btn-dark btn-sm">
WhatsApp
</button>
<details class="msg-header-menu">
  <summary aria-label="Conversation actions" title="Conversation actions">•••</summary>
  <div class="msg-row-menu-panel" role="group" aria-label="Conversation actions">
    <button type="button" data-action="read" onclick="event.stopPropagation();toggleConversationRead(${index})">${conversation.unread > 0 ? "Mark Read" : "Mark Unread"}</button>
    <button type="button" onclick="event.stopPropagation();toggleConversationPin(${index})">${conversation.isPinned ? "Unpin conversation" : "Pin conversation"}</button>
    <button type="button" class="msg-menu-delete" onclick="event.stopPropagation();deleteConversation(${index})">Delete conversation</button>
  </div>
</details>
</div>

</div>

<div class="message-thread-shell msg-chat-body">

${thread.map((m,messageIndex)=>{

const messageAttachments =
attachments.filter(a=>

a.message_id === m.id

);

/* =====================================
UNREAD DIVIDER
===================================== */

const previous =
thread[messageIndex - 1];

const showUnreadDivider = m.sender_id === conversation.otherUser &&
  !m.is_read &&
  (String(m.id) === String(initialUnreadMessage?.id) || !previous || previous.is_read);

return `

${
showUnreadDivider
? `
<div class="
message-unread-divider
">

<span>
Unread Messages
</span>

</div>
`
: ""
}

<div
data-message-id="${m.id}"
class="
message-bubble
${
m.sender_id ===
conversation.otherUser

? 'message-received'

: 'message-sent'
}
">

<div class="
message-bubble-text
">
${m.message || ""}
</div>

${
messageAttachments.length
? `

<div class="
message-attachments
">

${messageAttachments.map(file=>`

${
file.file_type?.startsWith("image/")

? `

<a
href="${file.file_url}"
target="_blank"
class="
message-image-link
">

<img
src="${file.file_url}"

onclick="
openImageLightbox(
'${file.file_url}'
)
"

class="
message-image-preview
cursor-pointer
"
/>

</a>

`

: file.file_type?.startsWith("audio/")

? `

<div class="
voice-message-card
">

<audio
controls
class="
voice-player
">

<source
src="${file.file_url}"
type="${file.file_type}"
>

</audio>

</div>

`

: `

<a
href="${file.file_url}"
target="_blank"
class="
message-file-card
">

<div class="
message-file-icon
">
📄
</div>

<div>

<div class="
message-file-name
">
${file.file_name || "Attachment"}
</div>

<div class="
message-file-type
">
${file.file_type || "File"}
</div>

</div>

</a>

`
}

`).join("")}

</div>

`
: ""
}

<div class="
message-reactions
">
</div>

<div class="
message-bubble-footer
">

<div class="
message-bubble-time
">
${m.created_at
? formatSATime(
m.created_at
)
: ""}
</div>

${
m.sender_id !== conversation.otherUser
? `
<div class="
message-status
${m.is_read ? 'seen' : 'sent'}
">
${m.is_read ? 'Seen' : 'Sent'}
</div>
`
: ""
}

</div>

</div>

`;
}).join("")}

${!thread.length && !pendingMessagesFor(conversation.otherUser, conversation.latest?.vehicle_id).length
  ? `<div class="msg-thread-empty">No messages yet. Start the conversation below.</div>`
  : ""}

${pendingMessagesFor(conversation.otherUser, conversation.latest?.vehicle_id).map(renderPendingMessage).join("")}

</div>

<div class="message-compose-shell msg-compose" id="composeShell-${index}">

<textarea
id="replyBox-${index}"
class="input message-reply-box"
placeholder="Type your reply..."

oninput="
window.handleTyping(${index})
"

></textarea>

<div class="msg-compose-actions">

<span class="msg-compose-hint">Sending as ${escapeMessageHtml(senderDisplayName)}</span>

<button
onclick="sendReply(${index})"
class="btn btn-gold btn-sm">

Send Message

</button>

</div>

</div>

</div>
`;
const threadBody = threadBox.querySelector(".message-thread-shell");
if(threadBody){
  const conversationKey = messageConversationKey(conversation.otherUser, conversation.latest?.vehicle_id);
  const savedPosition = threadScrollPositions.get(conversationKey);
  threadBody.addEventListener("scroll", ()=>{
    const atBottom = threadBody.scrollHeight - threadBody.scrollTop - threadBody.clientHeight < 48;
    threadScrollPositions.set(conversationKey, {top:threadBody.scrollTop, atBottom});
  }, {passive:true});
  requestAnimationFrame(()=>{
    if(savedPosition){
      threadBody.scrollTop = savedPosition.atBottom
        ? threadBody.scrollHeight
        : Math.min(savedPosition.top, threadBody.scrollHeight);
      return;
    }
    const unreadDivider = threadBody.querySelector(".message-unread-divider");
    if(initialUnreadMessage && unreadDivider){
      threadBody.scrollTop = Math.max(0,
        unreadDivider.getBoundingClientRect().top - threadBody.getBoundingClientRect().top + threadBody.scrollTop - 14);
    }else{
      threadBody.scrollTop = 0;
    }
  });
}

/* PHASE 6C — track which conversation this open thread
belongs to (the stable buyer + vehicle identity, not the
shift-prone index), then restore any saved draft into the
freshly rendered reply box. No draft: behaves exactly as
before. */
messageReplyDraftActive = {
index,
convKey: messageReplyDraftKeyForIndex(index)
};

restoreMessageReplyDraft(index);

if(!preserve){
  markIncomingMessagesReadOnOpen(conversation, thread);
}

}finally{

threadLoading = false;

}

};

/* =========================================
TYPING SYSTEM
========================================= */

let typingTimeout = null;

window.handleTyping =
async function(){

await updatePresence({
isOnline:true,
isTyping:true
});

clearTimeout(typingTimeout);

typingTimeout =
setTimeout(async ()=>{

await updatePresence({
isOnline:true,
isTyping:false
});

}, 1800);

};

/* =========================================
IMAGE LIGHTBOX
========================================= */

window.openImageLightbox =
function(url){

const lightbox =
document.getElementById(
"imageLightbox"
);

const image =
document.getElementById(
"lightboxImage"
);

if(
!lightbox ||
!image
){
return;
}

image.src = url;

lightbox.classList.remove(
"hidden"
);

document.body.style.overflow =
"hidden";

};

window.closeImageLightbox =
function(){

const lightbox =
document.getElementById(
"imageLightbox"
);

if(!lightbox){
return;
}

lightbox.classList.add(
"hidden"
);

document.body.style.overflow =
"";

};


window.sendReply =
async function(index, retryClientId=null){

const conversation =
window.currentConversations[index];

if(!conversation){
return;
}

const input =
document.getElementById(
`replyBox-${index}`
);

const pendingList = pendingMessagesFor(conversation.otherUser, conversation.latest.vehicle_id);
let pending = retryClientId
  ? pendingList.find(item => item.clientId === retryClientId)
  : null;
const message = pending ? pending.text : input.value.trim();

if(!message){
return;
}

input.disabled = true;

const sendButton =
document.querySelector(
`button[onclick="sendReply(${index})"]`
);

if(sendButton){
sendButton.disabled = true;
}

if(!pending){
  pending = {
    clientId:globalThis.crypto?.randomUUID?.() || `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    text:message,
    status:"sending",
    created_at:new Date().toISOString()
  };
  pendingList.push(pending);
  pendingMessagesByConversation.set(
    messageConversationKey(conversation.otherUser, conversation.latest.vehicle_id),
    pendingList
  );
}else{
  pending.status = "sending";
}

const threadBody = document.querySelector(`#conversation-${index} .message-thread-shell`);
const existingPendingNode = document.getElementById(`optimistic-message-${pending.clientId}`);
if(existingPendingNode){
  existingPendingNode.outerHTML = renderPendingMessage(pending);
}else if(threadBody){
  threadBody.insertAdjacentHTML("beforeend", renderPendingMessage(pending));
}
if(threadBody) threadBody.scrollTop = threadBody.scrollHeight;

let result;
try{
result = await sendConversationMessage({

receiverId:
conversation.otherUser,

vehicleId:
conversation.latest.vehicle_id,

message,

phone:
conversation.latest.phone || ""

});
}catch(sendError){
  console.error("Message send failed:", sendError);
  pending.status = "failed";
  const failedNode = document.getElementById(`optimistic-message-${pending.clientId}`);
  if(failedNode) failedNode.outerHTML = renderPendingMessage(pending);
  input.disabled = false;
  if(sendButton) sendButton.disabled = false;
  toast("Message could not be sent. Your text is still here; please retry.");
  return;
}

input.disabled = false;

if(sendButton){
sendButton.disabled = false;
}

if(result?.error || !result?.success){
pending.status = "failed";
const failedNode = document.getElementById(`optimistic-message-${pending.clientId}`);
if(failedNode) failedNode.outerHTML = renderPendingMessage(pending);
toast("Message could not be sent. Your text is still here; please retry.");

return;

}

toast("Message sent successfully");

pending.status = "sent";
const confirmedMessage = result.message;
const confirmedNode = document.getElementById(`optimistic-message-${pending.clientId}`);
if(confirmedNode){
  confirmedNode.id = `message-${confirmedMessage?.id || pending.clientId}`;
  confirmedNode.dataset.messageId = confirmedMessage?.id || "";
  const timeNode = confirmedNode.querySelector(".message-bubble-time");
  if(timeNode) timeNode.textContent = formatSATime(confirmedMessage?.created_at || new Date().toISOString());
  const statusNode = confirmedNode.querySelector(".message-status");
  if(statusNode){
    statusNode.className = `message-status ${confirmedMessage?.is_read ? "seen" : "sent"}`;
    statusNode.textContent = confirmedMessage?.is_read ? "Seen" : "Sent";
  }
  confirmedNode.classList.remove("msg-optimistic-message");
}
const pendingIndex = pendingList.findIndex(item => item.clientId === pending.clientId);
if(pendingIndex >= 0) pendingList.splice(pendingIndex, 1);
if(!pendingList.length){
  pendingMessagesByConversation.delete(messageConversationKey(conversation.otherUser, conversation.latest.vehicle_id));
}
conversation.messages = [...(conversation.messages || []), confirmedMessage].filter(Boolean);
conversation.latest = confirmedMessage || conversation.latest;
const row = document.querySelector(`[data-conversation-index="${index}"]`);
if(row){
  const preview = row.querySelector(".msg-row-preview");
  const timestamp = row.querySelector(".msg-row-time");
  if(preview) preview.textContent = confirmedMessage?.message || message;
  if(timestamp) timestamp.textContent = formatSATime(confirmedMessage?.created_at || new Date().toISOString());
}

/* RESET */

input.value = "";

/* PHASE 6C — the reply sent successfully, so clear ONLY
this conversation's draft entry (resolved from the exact
conversation object that was sent to, before the list
refresh below re-renders the box). Send failures above
keep the draft. */
await clearMessageReplyDraftForConversation(
buildMessageReplyDraftKey(
conversation.otherUser,
conversation.latest?.vehicle_id
)
);

};

window.retryOptimisticMessage = function(clientId){
  for(let index=0; index<(window.currentConversations || []).length; index++){
    const conversation = window.currentConversations[index];
    if(pendingMessagesFor(conversation.otherUser, conversation.latest?.vehicle_id).some(item => item.clientId === clientId)){
      return window.sendReply(index, clientId);
    }
  }
};

/* =========================================
DELETE CONVERSATION
========================================= */

window.deleteConversation =
async function(index){

const conversation =
window.currentConversations[index];

if(!conversation){
return;
}

const confirmed =
confirm(
"Delete this conversation?"
);

if(!confirmed){
return;
}

try{

const { error } =
await supabase
.from("messages")
.delete()
.eq(
"vehicle_id",
conversation.latest.vehicle_id
)
.or(
`sender_id.eq.${conversation.otherUser},receiver_id.eq.${conversation.otherUser}`
);

if(error){

console.error(
"Delete conversation failed:",
error
);

alert(
"Failed to delete conversation"
);

return;

}

/* If the deleted conversation was open,
close it intentionally so the empty
placeholder state is shown */

if(
activeConversation &&
String(activeConversation.vehicleId) ===
String(conversation.latest.vehicle_id)
&&
String(activeConversation.otherUserId) ===
String(conversation.otherUser)
){

activeConversation = null;

}

await loadMessages();

alert(
"Conversation deleted"
);

}
catch(error){

console.error(error);

alert(
"Something went wrong"
);

}

};

/* =========================================
CLEANUP
========================================= */

window.addEventListener(
"beforeunload",
()=>{

  updatePresence({
isOnline:false,
isTyping:false
});

if(realtimeChannel){

supabase.removeChannel(
realtimeChannel
);

}

}
);
