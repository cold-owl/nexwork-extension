import {describe,expect,it} from "vitest";
import {parseManagedToolVersions,VERSION_MANAGER_DEFINITIONS} from "./versionManagers.js";
import {TOOLCHAIN_DEFINITIONS} from "../execution/toolchainProbe.js";
describe("version manager inventory",()=>{
 it("maps each manager to a registered read-only version probe",()=>{for(const m of VERSION_MANAGER_DEFINITIONS)expect(TOOLCHAIN_DEFINITIONS[m.probeId],m.id).toBeDefined();});
 it("parses installed mise versions",()=>{expect(parseManagedToolVersions("mise",JSON.stringify({node:[{version:"22.14.0"}],python:[{version:"3.13.1"}],other:[{version:"1.0.0"}]}))).toEqual([{tool:"node",version:"22.14.0",state:"installed"},{tool:"python",version:"3.13.1",state:"installed"}]);});
 it("marks asdf versions as selected",()=>{expect(parseManagedToolVersions("asdf","nodejs 22.14.0 /workspace/.tool-versions")).toEqual([{tool:"node",version:"22.14.0",state:"selected"}]);});
 it("parses fnm, pyenv and Volta",()=>{expect(parseManagedToolVersions("fnm","v22.14.0\nv20.18.1")).toEqual([{tool:"node",version:"22.14.0",state:"installed"},{tool:"node",version:"20.18.1",state:"installed"}]);expect(parseManagedToolVersions("pyenv","3.13.1\nsystem\n3.12.8")).toEqual([{tool:"python",version:"3.13.1",state:"installed"},{tool:"python",version:"3.12.8",state:"installed"}]);expect(parseManagedToolVersions("volta","node@22.14.0\nnpm@10.9.2")).toEqual([{tool:"node",version:"22.14.0",state:"installed"},{tool:"npm",version:"10.9.2",state:"installed"}]);});
 it("parses Rustup and uv interpreters without paths",()=>{expect(parseManagedToolVersions("rustup","stable-x86_64-unknown-linux-gnu (default)")).toEqual([{tool:"rust",version:"stable-x86_64-unknown-linux-gnu",state:"installed"}]);expect(parseManagedToolVersions("uv",JSON.stringify([{implementation:"cpython",version:"3.13.1",path:"/private/path"}]))).toEqual([{tool:"python",version:"3.13.1",state:"installed"}]);});
 it("rejects malformed and unknown output",()=>{expect(parseManagedToolVersions("mise","not-json")).toEqual([]);expect(parseManagedToolVersions("unknown","1.2.3")).toEqual([]);});
});
