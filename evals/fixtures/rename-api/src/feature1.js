import { fetchUserRecord } from "./client.js";

export function feature1(id) {
  const user = fetchUserRecord(id + 1);
  return user.name.toUpperCase();
}
