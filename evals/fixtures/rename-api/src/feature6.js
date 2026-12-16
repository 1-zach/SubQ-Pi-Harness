import { fetchUserRecord } from "./client.js";

export function feature6(id) {
  const user = fetchUserRecord(id + 6);
  return user.name.toUpperCase();
}
