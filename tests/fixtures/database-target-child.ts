/**
 * Child process of `database-target.test.ts`: runs only the write scripts' database guard and
 * prints a marker when it lets the run through. Nothing connects, so remote URLs are safe here.
 */
import { assertWritableDatabase } from "../../scripts/lib/database-target.js";

assertWritableDatabase("probe");
process.stdout.write("guard passed\n");
