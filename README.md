# KOReader Highlights Importer Plugin for Obsidian

<!-- Badges -->
![release](https://img.shields.io/github/v/release/t5k6/obsidian-koreader-highlights)
![license](https://img.shields.io/github/license/t5k6/obsidian-koreader-highlights)
![downloads](https://img.shields.io/github/downloads/t5k6/obsidian-koreader-highlights/total)

This plugin imports **highlights and notes** from [KOReader](https://github.com/koreader/koreader) into [Obsidian](https://obsidian.md/) notes. It scans for `.sdr` directories (sdr = "Sidecar Directory"), parses Lua metadata files, and saves both highlights and associated notes into Markdown files within Obsidian.


## ✨ Features

### Core Functionality

- **Complete Highlight Import**: Bring over all highlights and associated notes from KOReader
- **Duplicate Handling**: Intelligent detection and management of duplicate highlights

### Customization

- **Flexible Configuration**: Set mount points, excluded folders, and allowed file types
- **Frontmatter Control**: Choose which metadata fields to include (title, author, pages, etc.)
- **Template System**: Customize how highlights are rendered with templating

### Metadata & Organization

- **Automatic Metadata Extraction**: Captures author, title, description, pages, and keywords
- **Reading Statistics**: Optional integration with KOReader's statistics database
- **Structured Output**: Highlights organized by chapter and page number

## 📦 Installation

### Recommended: Via Obsidian Community Plugins

1. Open Obsidian and go to **Settings → Community plugins**
2. Click **Browse** and search for "KOReader Highlights Importer"
3. Click **Install**, then enable the plugin

### Manual Installation

1. Download the latest release from GitHub
2. Extract into your vault's plugins folder:
   `[vault]/.obsidian/plugins/koreader-highlights-importer`
3. Restart Obsidian and enable the plugin in Settings

> 💡 **Tip**: Find your plugins folder by clicking the 📂 icon next to "Installed plugins" in Community plugins settings.

## ⚙️ Configuration

Access settings via **Settings → Community plugins → KOReader Highlights Importer**

### Essential Settings

- **KOReader Mount Point**: Path where your device is mounted (e.g., `/Volumes/KOBOeReader`)
- **Highlights Folder**: Destination for imported notes (e.g., `Reading/Highlights`)
- **Excluded Folders**: Comma-separated list (e.g., `.adds,.kobo`)
- **Allowed File Types**: Restrict to specific formats (e.g., `epub,pdf`)

### Advanced Options

- **Frontmatter Fields**: Select which metadata fields to include
- **Duplicate Checking**: Choose between folder-only or full vault checking
- **Debug Level**: Adjust logging verbosity for troubleshooting

## 🚀 Usage

Here's how to use the KOReader Highlights Importer:
1. **Connect your KOReader device to your computer and ensure it's mounted.** You should see it as a removable drive or volume.
2. **Open your Obsidian vault.**
3. **Trigger the Import Process:** You can import highlights in two ways:
   - **Using the Command Palette:** Press `Ctrl/Cmd + P`, type "Import KOReader Highlights", and select the command.
   - **Using the button in the plugin settings:** Click the "Import KOReader Highlights" button in the plugin settings.
4. **(Optional) Scan for Highlights First:** If you want to see which files will be processed before importing, you can use the "Scan KOReader for Highlights" command. This will generate a list of found `.sdr` directories in a note named "KOReader SDR Scan Report.md".
5. **(Optional) Automated Imports:** For scheduled or unattended imports (e.g., via Cron plugin with cloud-synced files), enable **"Silent import mode"** in plugin settings to automatically handle duplicates without showing merge dialogs. Perfect for Syncthing/Dropbox workflows and mobile-first users. See the [Wiki FAQ](https://github.com/t5k6/obsidian-koreader-highlights/wiki/Frequently-Asked-Questions-FAQ#can-i-automate-imports-with-scripts-or-scheduling) for setup details.

## 🎨 Templating System

Customize your notes by creating your own templates in the folder specified in the settings (default: `KOReader/Templates`).

### Template Features

- **Conditional Logic**: Only show sections when variables exist: `{{#note}}> [!NOTE] {{note}}\n{{/note}}`
- **Automatic Note Formatting**: Notes are automatically blockquoted if you don't format them
- **Rich Variable Set**: Access book metadata, highlight data, timestamps, and more
- **Powerful Filters**: Transform data with `dateFormat`, `upper`, `lower`, `truncate`, and more
- **Dynamic Values**: Use `{{time}}` for current timestamps and `{{randomHex}}` for unique IDs

### New in Recent Updates

- **`{{time}}`** - Current timestamp in `YYYY/MM/DD HH:mm:ss` format
- **`{{randomHex}}`** - Random 4-character hex string for generating unique IDs
- **`dateFormat` filter** - Format dates with custom patterns:
  - Braced tokens: `{{date|dateFormat:{YYYY}-{MM}-{DD}}}`
  - Unbraced tokens: `{{date|dateFormat:YYYYMMDD}}`
  - Presets: `locale`, `daily-note`

✍️ **Full Documentation**: The wiki has a comprehensive guide on the templating engine, including all available variables, conditional blocks, and filters.
[Learn all about Customizing with Templates](https://github.com/t5k6/obsidian-koreader-highlights/wiki/Customizing-with-Templates)


**Troubleshooting**
- **Error Messages:** If you encounter issues, open the Obsidian Developer Console (`Ctrl/Cmd + Shift + I` on Windows/Linux, `Cmd + Option + I` on macOS) and check for error messages related to the plugin.
- **Mount Point:** Double-check that you've entered the correct mount point for your KOReader device in the plugin settings.
- **Permissions:** Ensure that Obsidian has the necessary permissions to access the mounted KOReader device and your specified highlights folder.

## Development

- **Install Dependencies** with [pnpm](https://pnpm.io/): `pnpm install`
- **Building**: Use `pnpm run build` to compile the plugin.
  - Or `pnpm run dev` if you want to use Obsidian's Developer Tools to debug.
- **Testing**: Run the test suite with `pnpm test` (Vitest).

## Contributing

Contributions are welcome! Please fork the repository, make your changes, and submit a pull request.

## License

This project is licensed under the MIT License.
