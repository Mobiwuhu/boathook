import { installStorage } from "./index.ts";
import { sqliteStorage } from "./sqlite.ts";

installStorage(sqliteStorage);
