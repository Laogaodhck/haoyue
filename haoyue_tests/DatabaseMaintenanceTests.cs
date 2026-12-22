using Haoyue.Runtime.Data;
using Haoyue.Runtime.Events;
using Microsoft.Data.Sqlite;

namespace Haoyue.Tests;

/// <summary>
/// 数据层维护：SQLite 在线备份必须产出一致、可独立打开的快照，并完成完整性校验。
/// </summary>
public sealed class DatabaseMaintenanceTests : IDisposable
{
    private readonly string _dir = Path.Combine(
        Path.GetTempPath(), "haoyue-database-maintenance-tests", Guid.NewGuid().ToString("N"));

    public DatabaseMaintenanceTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    [Fact]
    public void BackupTo_CreatesConsistentStandaloneSnapshot()
    {
        var database = new HaoyueDatabase(Path.Combine(_dir, "source.db"));
        var timestamp = DateTimeOffset.Parse("2026-12-22T08:00:00Z");
        database.AppendEvent(timestamp, "BackupProbe", """{"ok":true}""");

        var backupPath = Path.Combine(_dir, "backups", "snapshot.db");
        database.BackupTo(backupPath);

        Assert.True(File.Exists(backupPath));
        var restored = new HaoyueDatabase(backupPath);
        var events = restored.RecentEvents();
        var persisted = Assert.Single(events, row => row.Type == "BackupProbe");
        Assert.Equal("""{"ok":true}""", persisted.Payload);
        Assert.Equal(timestamp.ToString("O"), persisted.Timestamp);
    }

    [Fact]
    public void RestoreFrom_ReplacesCurrentDatabaseWithBackupContents()
    {
        var database = new HaoyueDatabase(Path.Combine(_dir, "live.db"));
        database.AppendEvent(DateTimeOffset.Parse("2026-12-22T08:00:00Z"), "BeforeBackup", """{"v":1}""");
        var backupPath = Path.Combine(_dir, "backups", "snapshot.db");
        database.BackupTo(backupPath);

        database.AppendEvent(DateTimeOffset.Parse("2026-12-22T09:00:00Z"), "AfterBackup", """{"v":2}""");
        Assert.Contains(database.RecentEvents(), row => row.Type == "AfterBackup");

        database.RestoreFrom(backupPath);

        var restoredEvents = database.RecentEvents();
        Assert.Contains(restoredEvents, row => row.Type == "BeforeBackup");
        Assert.DoesNotContain(restoredEvents, row => row.Type == "AfterBackup");
    }

    [Fact]
    public void RestoreFrom_RejectsMissingOrCorruptedBackup()
    {
        var database = new HaoyueDatabase(Path.Combine(_dir, "live.db"));
        Assert.Throws<FileNotFoundException>(() => database.RestoreFrom(Path.Combine(_dir, "missing.db")));

        var corruptPath = Path.Combine(_dir, "corrupt.db");
        File.WriteAllText(corruptPath, "not a sqlite database");
        Assert.ThrowsAny<Exception>(() => database.RestoreFrom(corruptPath));
    }
}