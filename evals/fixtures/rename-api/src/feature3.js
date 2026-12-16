import { fetchUserRecord } from "./client.js";

export function feature3(id) {
  const user = fetchUserRecord(id + 3);
  return user.name.toUpperCase();
}
