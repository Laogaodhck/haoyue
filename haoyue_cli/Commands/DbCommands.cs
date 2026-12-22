using System.CommandLine;
using Haoyue.Runtime.Configuration;
using Haoyue.Runtime.Data;
using Spectre.Console;

namespace Haoyue.Cli.Commands;

/// <summary>
/// SQLite 数据库手动备份与恢复入口。
/// 升级前快照由桌面端在拉起安装器前自动调用 `haoyue db backup &lt;path&gt;` 生成；
/// 恢复通过 `haoyue db restore &lt;path&gt;` 执行，需先退出桌面端 / daemon，恢复后重启生效。
/// </summary>
public static class DbCommands
{
    private const int DefaultRetention = 10;

    public static Command Build()
    {
        var command = new Command("db", "Backup or restore the SQLite database");

        var backupOutputArg = new Argument<string?>("path")
        {
            Arity = ArgumentArity.ZeroOrOne,
            Description = "Optional destination .db path (defaults to ~/.haoyue/backups/haoyue-<timestamp>.db)",
        };
        var backup = new Command("backup", "Create a consistent SQLite snapshot (safe while the app is running)");
        backup.Add(backupOutputArg);
        backup.SetAction(parse =>
        {
            var requested = parse.GetValue(backupOutputArg);
            var destination = string.IsNullOrWhiteSpace(requested)
                ? DefaultBackupPath(DateTimeOffset.Now)
                : Path.GetFullPath(requested);
            try
            {
                using var rt = CliHost.CreateRuntime();
                rt.Database.BackupTo(destination);
                if (string.IsNullOrWhiteSpace(requested)) PruneOldBackups(Path.GetDirectoryName(destination)!, DefaultRetention);
                var size = new FileInfo(destination).Length;
                AnsiConsole.MarkupLine($"[green]Backup created[/] {Markup.Escape(destination)} ({size} bytes)");
                return 0;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
            {
                AnsiConsole.MarkupLine($"[red]Backup failed:[/] {Markup.Escape(ex.Message)}");
                return 1;
            }
        });
        command.Add(backup);

        var restoreSourceArg = new Argument<string>("path") { Description = "Backup .db file to restore from" };
        var restore = new Command("restore", "Restore the SQLite database from a backup (quit the app/daemon first)");
        restore.Add(restoreSourceArg);
        restore.SetAction(parse =>
        {
            var source = Path.GetFullPath(parse.GetRequiredValue(restoreSourceArg));
            try
            {
                new HaoyueDatabase().RestoreFrom(source);
                AnsiConsole.MarkupLine($"[green]Database restored[/] from {Markup.Escape(source)}");
                AnsiConsole.MarkupLine("[yellow]Restart the desktop app / daemon to use the restored data.[/]");
                return 0;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
            {
                AnsiConsole.MarkupLine($"[red]Restore failed:[/] {Markup.Escape(ex.Message)}");
                return 1;
            }
        });
        command.Add(restore);
        return command;
    }

    /// <summary>默认快照路径：~/.haoyue/backups/haoyue-&lt;本地时间戳&gt;.db。</summary>
    public static string DefaultBackupPath(DateTimeOffset now) =>
        Path.Combine(HaoyuePaths.BackupsDir, $"haoyue-{now:yyyyMMdd-HHmmss}.db");

    /// <summary>仅保留最新的 <paramref name="keep"/> 份默认命名快照，避免手动备份无限增长。</summary>
    public static void PruneOldBackups(string directory, int keep)
    {
        if (!Directory.Exists(directory)) return;
        foreach (var file in Directory.EnumerateFiles(directory, "haoyue-*.db")
                     .OrderByDescending(File.GetLastWriteTimeUtc)
                     .Skip(Math.Max(0, keep)))
        {
            try { File.Delete(file); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }
}