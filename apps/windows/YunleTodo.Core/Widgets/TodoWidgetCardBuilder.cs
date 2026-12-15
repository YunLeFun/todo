using System.Text.Json;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;

namespace YunleTodo.Core.Widgets;

public sealed record TodoWidgetTaskPayload(
    string Id,
    string Title,
    string? DueLabel,
    bool IsImportant);

public sealed record TodoWidgetCardPayload(
    string ViewTitle,
    int ActiveCount,
    string AccountLabel,
    IReadOnlyList<TodoWidgetTaskPayload> Tasks,
    string PartitionToken = "");

/// <summary>
/// Builds Windows 11 Widget Adaptive Card template and data JSON from local SQLite snapshot
/// without triggering OAuth token refresh or mutating authentication state.
/// </summary>
public static class TodoWidgetCardBuilder
{
    public const int MaxWidgetTasks = 5;

    public static string BuildAdaptiveCardTemplateJson() => """
        {
          "type": "AdaptiveCard",
          "version": "1.5",
          "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
          "body": [
            {
              "type": "ColumnSet",
              "columns": [
                {
                  "type": "Column",
                  "width": "stretch",
                  "items": [
                    {
                      "type": "TextBlock",
                      "text": "${viewTitle}",
                      "weight": "Bolder",
                      "size": "Medium",
                      "wrap": false
                    }
                  ]
                },
                {
                  "type": "Column",
                  "width": "auto",
                  "items": [
                    {
                      "type": "TextBlock",
                      "text": "${activeCountText}",
                      "isSubtle": true,
                      "weight": "Bolder",
                      "size": "Medium"
                    }
                  ]
                }
              ]
            },
            {
              "type": "TextBlock",
              "text": "${emptyText}",
              "isSubtle": true,
              "wrap": true,
              "isVisible": "${showEmpty}"
            },
            {
              "type": "Container",
              "$data": "${tasks}",
              "spacing": "Small",
              "items": [
                {
                  "type": "ColumnSet",
                  "columns": [
                    {
                      "type": "Column",
                      "width": "auto",
                      "verticalContentAlignment": "Center",
                      "items": [
                        {
                          "type": "ActionSet",
                          "actions": [
                            {
                              "type": "Action.Execute",
                              "title": "○",
                              "verb": "completeTask",
                              "data": {
                                "taskId": "${id}",
                                "partitionToken": "${partitionToken}"
                              }
                            }
                          ]
                        }
                      ]
                    },
                    {
                      "type": "Column",
                      "width": "stretch",
                      "verticalContentAlignment": "Center",
                      "items": [
                        {
                          "type": "TextBlock",
                          "text": "${title}",
                          "wrap": false,
                          "weight": "Default"
                        },
                        {
                          "type": "TextBlock",
                          "text": "${dueLabel}",
                          "size": "Small",
                          "isSubtle": true,
                          "spacing": "None",
                          "isVisible": "${hasDue}"
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          ],
          "actions": [
            {
              "type": "Action.Execute",
              "title": "打开云待办",
              "verb": "openApp"
            }
          ]
        }
        """;

    public static TodoWidgetCardPayload CreatePayload(
        TodoWorkspaceSnapshot snapshot,
        DateOnly today,
        string accountLabel,
        int maxTasks = MaxWidgetTasks)
    {
        var todayKey = TodoJson.FormatDateKey(today);
        var myDayTasks = snapshot.Tasks
            .Where(t => !t.IsCompleted && string.Equals(t.MyDayDate, todayKey, StringComparison.Ordinal))
            .OrderByDescending(t => t.IsImportant)
            .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
            .ToList();

        var sourceTasks = myDayTasks.Count > 0
            ? myDayTasks
            : snapshot.Tasks
                .Where(t => !t.IsCompleted)
                .OrderByDescending(t => t.IsImportant)
                .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
                .ToList();

        var viewTitle = myDayTasks.Count > 0 ? "我的一天" : "全部待办";
        var items = sourceTasks
            .Take(Math.Max(1, maxTasks))
            .Select(t => new TodoWidgetTaskPayload(
                t.Id,
                t.Title,
                t.DueDate is { } d ? TodoJson.FormatDateKey(d) : null,
                t.IsImportant))
            .ToList();

        return new TodoWidgetCardPayload(
            ViewTitle: viewTitle,
            ActiveCount: sourceTasks.Count,
            AccountLabel: accountLabel,
            Tasks: items,
            PartitionToken: snapshot.Partition.PartitionToken);
    }

    public static string BuildDataJson(TodoWidgetCardPayload payload)
    {
        var model = new
        {
            viewTitle = payload.ViewTitle,
            activeCountText = $"{payload.ActiveCount} 项",
            accountLabel = payload.AccountLabel,
            showEmpty = payload.Tasks.Count == 0,
            emptyText = "今日暂无待办，可在云待办中添加任务",
            tasks = payload.Tasks.Select(t => new
            {
                id = t.Id,
                partitionToken = payload.PartitionToken,
                title = t.IsImportant ? $"★ {t.Title}" : t.Title,
                dueLabel = t.DueLabel ?? "",
                hasDue = !string.IsNullOrWhiteSpace(t.DueLabel),
            }).ToArray(),
        };

        return JsonSerializer.Serialize(model, TodoJson.SerializerOptions);
    }
}
