import { fetchUserRecord } from "./client.js";

export function feature5(id) {
  const user = fetchUserRecord(id + 5);
  return user.name.toUpperCase();
}
