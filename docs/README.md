# Architecture

```mermaid
flowchart LR
    WX[WeChat owner] <--> Direct[Direct gateway]
    Direct <--> T3[T3 orchestration]
    Direct <--> Workspace[Local project workspace]
    Direct <--> State[(Gateway state)]
    click Direct "./direct.md"
```

The [direct gateway](direct.md) owns authorization, T3 routing, activity tracking, and WeChat delivery.
