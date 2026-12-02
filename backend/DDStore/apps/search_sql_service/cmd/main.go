package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/configs"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/db"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/handler"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/logger"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/repos"
	"github.com/Phuong-Hoang-Dai/DDStore/app/search_sql_service/internal/service"
)

func main() {
	logger.Setup("search_sql_service")
	configs.LoadConfig()

	pool, err := db.SetupPostgres(context.Background())
	if err != nil {
		log.Fatal("Error connecting postgres: ", err)
	}
	defer pool.Close()

	searchService := service.NewSearchService(repos.NewPgProductRepo(pool))
	srv := handler.SetupHttp(searchService)

	go func() {
		log.Printf("search_sql_service listening on %s", srv.Addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal("Error starting server: ", err)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	log.Println("shutting down...")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Println("forced shutdown:", err)
	}
	log.Println("done")
}
