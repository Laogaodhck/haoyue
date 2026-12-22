using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Storage;

namespace haoyue_webserver.Data;

public static class DatabaseMigration
{
    /// <summary>
    /// 生产库走迁移；早期版本用 EnsureCreated 建的库没有 __EFMigrationsHistory，
    /// 直接 Migrate() 会重放 InitialCreate 并撞「table already exists」。
    /// 这里把「表已存在但无历史」的库基线到首个迁移，后续迁移照常叠加。
    /// </summary>
    public static void Apply(AppDbContext db)
    {
        var creator = db.GetService<IRelationalDatabaseCreator>();
        if (creator.Exists() && creator.HasTables() && !db.Database.GetAppliedMigrations().Any())
        {
            var history = db.GetService<IHistoryRepository>();
            var initialMigration = db.Database.GetMigrations().First();
            db.Database.ExecuteSqlRaw(history.GetCreateIfNotExistsScript());
            db.Database.ExecuteSqlRaw(
                history.GetInsertScript(new HistoryRow(initialMigration, ProductInfo.GetVersion())));
        }

        db.Database.Migrate();
        ApplyPragmas(db);
    }

    /// <summary>
    /// SQLite 持久/连接级调优：WAL 提升读写并发，busy_timeout=10s 避免瞬时锁冲突直接失败，
    /// synchronous=NORMAL 在 WAL 下兼顾吞吐与崩溃一致性（与 Runtime 的 HaoyueDatabase 一致）。
    /// journal_mode=WAL 是数据库文件级持久设置，每次启动执行幂等。
    /// </summary>
    public static void ApplyPragmas(AppDbContext db)
    {
        var connection = db.Database.GetDbConnection();
        var shouldClose = connection.State != System.Data.ConnectionState.Open;
        if (shouldClose) connection.Open();
        try
        {
            using var command = connection.CreateCommand();
            command.CommandText = "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;";
            command.ExecuteNonQuery();
        }
        finally
        {
            if (shouldClose) connection.Close();
        }
    }
}
