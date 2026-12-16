import { fetchUserRecord } from "./client.js";

export function feature2(id) {
  const user = fetchUserRecord(id + 2);
  return user.name.toUpperCase();
}
