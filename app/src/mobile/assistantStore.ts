// Saved Assistant chats in localStorage (kept apart so AuthProvider can clear them without importing the panel).
const STORE_PREFIX = "ctp.assistant.v1";   // the open chat survives a reload or an app switch (no photos kept)
/** One chat per signed-in user, so a shared phone never shows the last rep's customers. */
export const storeKey = (userId: string | undefined) => `${STORE_PREFIX}:${userId ?? "anon"}`;
/** Called on sign-out: drops every saved Assistant chat on this device. */
export function clearAssistantChats() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(STORE_PREFIX)) localStorage.removeItem(k);
    }
  } catch { /* storage blocked: nothing saved to clear */ }
}
