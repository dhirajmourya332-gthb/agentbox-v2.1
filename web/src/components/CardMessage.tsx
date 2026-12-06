import type { ReactNode } from "react";
import { ApprovalCard, IntegrationStepsCard } from "./Setup.tsx";
import { SetupRequestCard } from "./Requests.tsx";
import { PlanCard } from "./Plan.tsx";
import { RoadmapCard } from "./Roadmap.tsx";
import { ReviewCard } from "../views/Changes.tsx";

/** Message authors that are cards (the message content is the card's id), shared by the room, a chat and a group. */
export const CARD_AUTHORS = ["integration", "approval", "setup_request", "plan", "review", "roadmap"];

/** The card a card message shows, in the usual message row. */
export function CardMessage({ author, id, active = false }: { author: string; id: string; active?: boolean }): ReactNode {
  return (
    <div className="msg">
      <span aria-hidden="true" />
      {author === "integration" ? <IntegrationStepsCard id={id} active={active} />
        : author === "setup_request" ? <SetupRequestCard id={id} />
        : author === "plan" ? <PlanCard id={id} />
        : author === "review" ? <ReviewCard id={id} />
        : author === "roadmap" ? <RoadmapCard id={id} /> : <ApprovalCard id={id} />}
    </div>
  );
}
