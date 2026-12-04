import { defineRailway, service } from "railway/iac";

export const partial = "mindbody-mcp";

export default defineRailway((ctx, project) => {
  const mindbodyMcp = service("mindbody-mcp", {
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    healthcheck: "/health",
    healthcheckTimeout: 60,
    deploy: {
      sleepApplication: true,
      drainingSeconds: 30,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
    },
  });

  return project(ctx.projectName ?? "mindbody-mcp", {
    variables: { managed: false },
    resources: [mindbodyMcp],
  });
});
