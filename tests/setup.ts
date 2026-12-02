import { afterAll } from "vitest";
import { removeTempDirs } from "./helpers.js";
import { DEFAULT_CONFIG } from "../src/config/config.js";

// Scheduling must not depend on how full the test machine's memory is; resource tests turn it on.
DEFAULT_CONFIG.resources.enabled = false;

afterAll(removeTempDirs);
