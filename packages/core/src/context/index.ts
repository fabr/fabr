/*
 * Copyright (c) 2026 Nathan Keynes <nkeynes@deadcoderemoval.net>
 *
 * This file is part of Fabr.
 *
 * Fabr is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later
 * version.
 *
 * Fabr is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
 * details.
 *
 * You should have received a copy of the GNU General Public License along with
 * Fabr. If not, see <https://www.gnu.org/licenses/>.
 */

/* The build context's public API: a configuration of the model and the
 * context a rule runs in. Modules of this directory not exported here are
 * the framework's own. */
export { BuildContext } from "./BuildContext";
export type { IRepositoryMember } from "./BuildContext";
export { isWords, mapEntryError, mapEntryOrigin, PropertyMap, PropertyMapValue, toEnvironment } from "./PropertyMap";
export { TargetContext } from "./TargetContext";
export type { SyntheticTarget, SyntheticTargetInput, SyntheticTargetInputs } from "./TargetContext";
export { CommandValue, MaterializedCommandList, MaterializedCommandPipeline, MaterializedCommandStage } from "./Commands";
export { collectLists, PERMISSIVE_RESOLUTION, ResolutionOptions } from "./CollectionPoint";
export {
  COMPILE_KEY,
  ContainedSources,
  DEPENDENCIES_KEY,
  EXTENDS_KEY,
  MaterializedRequirements,
  NoRequirements,
  OPTIONAL_PROVIDED_KEY,
  PackageSources,
  ResolutionSpec,
  PROVIDED_KEY,
  RUNTIME_KEY,
  RequiredSources,
  Requirements,
  ResolvedRequirements,
  Unmaterialized,
} from "./Collection";
