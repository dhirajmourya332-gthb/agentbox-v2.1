import type { ReactNode } from "react";
import { ApprovalCard, IntegrationStepsCard } from "./Setup.tsx";
import { SetupRequestCard } from "./Requests.tsx";
import { PlanCard } from "./Plan.tsx";
import { RoadmapCard } from "./Roadmap.tsx";
import { ReviewCard } from "../views/Changes.tsx";

/** Message authors that are cards (the message content is the card's id), shared by the room, a chat and a group. */
export const CARD_AUTHORS = ["integration", "approval", "setup_request", "plan", "review", "roadmap"];

/** The card a card message shows, in the usual message row. */
/** `bare`: just the card, without the message row's avatar gutter (the Admin Todos tab). */
export function CardMessage({ author, id, active = false, bare = false, messageId }: { author: string; id: string; active?: boolean; bare?: boolean; messageId?: string }): ReactNode {
  // The same anchor as a normal message, so "Show in chat" can scroll to it and flash it.
  const anchor = messageId && !bare ? { id: `msg-${messageId}`, tabIndex: -1, "data-msg-id": messageId, "data-author": author } : {};
  return (
    <div className={bare ? undefined : "msg"} {...anchor}>
      {!bare && <span aria-hidden="true" />}
      {author === "integration" ? <IntegrationStepsCard id={id} active={active} />
        : author === "setup_request" ? <SetupRequestCard id={id} />
        : author === "plan" ? <PlanCard id={id} />
        : author === "review" ? <ReviewCard id={id} />
        : author === "roadmap" ? <RoadmapCard id={id} /> : <ApprovalCard id={id} />}
    </div>
  );
}
