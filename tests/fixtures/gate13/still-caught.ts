import { fetchAllPages as pageAll, mindbodyClient as client } from "../../../src/api/client.js";

// Forms that must stay compile errors. An unused @ts-expect-error fails the gate.
export async function stillCaught(dynamicPath: string) {
  // @ts-expect-error a paged path with no Limit/Offset (use fetchAllPages)
  await client?.get("/class/classes");
  // @ts-expect-error a paged path with a config that does not page
  await client.get("/class/classes", { params: { ClassIds: [1] } });
  // @ts-expect-error fetchAllPages on a path the spec does not page
  await pageAll(client, "/class/classvisits", {}, "Visits");
  // @ts-expect-error a path typed `string`
  await client.get(dynamicPath);
  // @ts-expect-error a path the spec does not define
  await client.get("/class/nosuchpath");
  // @ts-expect-error a POST to a path the spec does not define
  await client.post("/class/nosuchwrite", {});
  // @ts-expect-error a POST built from a `string`
  await client.post(dynamicPath, {});
}
