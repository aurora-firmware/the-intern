/** The configuration a component reads and writes: its sections, and the errors that refuse a value or a change. */
export {
    ConfigError,
    type ConfigSection,
    ConfigValueError,
    defineConfigSection,
    type LoadedConfig,
} from "../../config/config_file.ts";
export { ConfigChangeRefused, type ConfigStore } from "../../config/config_writer.ts";
