import { createFileRoute } from "@tanstack/react-router";
import { Invite } from "../views/Invite.tsx";

export const Route = createFileRoute("/invite")({
  component: Invite,
});
