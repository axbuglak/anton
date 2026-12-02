import { useState, type ReactElement } from "react";
import { ChatView } from "./ChatView.js";

/** Holds which conversation is open. P2-08 replaces the state with the router and the list. */
export function ChatController(): ReactElement {
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  return (
    <ChatView
      conversationId={activeConversationId}
      onConversationCreated={setActiveConversationId}
    />
  );
}
