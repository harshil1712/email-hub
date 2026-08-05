import { createRootRoute, Outlet } from "@tanstack/react-router";

export const Route = createRootRoute({
  component: () => <Outlet />,
  head: () => ({
    meta: [
      { title: "Relay Email Hub" },
      {
        name: "description",
        content: "One operational inbox for every product email address.",
      },
    ],
  }),
});
