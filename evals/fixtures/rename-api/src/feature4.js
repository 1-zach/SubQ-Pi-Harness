import { fetchUserRecord } from "./client.js";

export function feature4(id) {
  const user = fetchUserRecord(id + 4);
  return user.name.toUpperCase();
}
