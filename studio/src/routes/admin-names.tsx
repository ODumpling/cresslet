import { createFileRoute } from "@tanstack/react-router";
import { AdminNames } from "../views/admin/Names.tsx";

export const Route = createFileRoute("/admin-names")({
  component: AdminNames,
});
